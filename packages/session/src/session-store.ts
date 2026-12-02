import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';

import type { StageOutcome } from '@nodeint/migent-kernel';
import {
  classifyOrphanedExecution,
  ConfigurationError,
  JSON_INDENT,
  legacyClientOf,
  missingCompletionOutputNames,
  nonemptyArtifact,
  OutputsMissing,
  processMetadataPayload,
  type ProcessStartInfo,
  raiseReapDecision,
  REAP_ALREADY_EXITED,
  REAP_STILL_RUNNING,
  REAP_UNVERIFIED,
  shouldPublishOutputs,
  utcNow,
  writeFileAtomic,
  writeJsonAtomic,
} from '@nodeint/migent-kernel';
import { VERIFY_ARTIFACT, type WorkflowDocument } from '@nodeint/migent-workflow';

import { TURN_PAD_WIDTH } from './constants.js';
import { sessionEventLog } from './event-log.js';
import { completeManuallyLocked, requireSessionDirectory } from './manual-completion.js';
import { publishNextSuggestions } from './next-handoff.js';
import { readPendingResumes } from './resume-pending.js';
import { writeFailureReport } from './session-failure-report.js';
import { readSessionManifest } from './session-fold-read.js';
import { planExecutionSave } from './session-ledger.js';
import { assertSessionLockHeld, SessionLock, SessionLockHeldError, sessionLockHeldLocally } from './session-lock.js';
import { assertSessionId } from './session-selection.js';
import {
  appendExecutionSaveEvents,
  appendExecutionStarted,
  createSessionFiles,
  executionIdFor,
  type FinishExecutionSaveInput,
  isEndedExecutionStatus,
  openExecutionDirectory,
  skippedExecutionMetadata,
  skipRecordOf,
  writeExecutionInput,
  writeStartedExecution,
} from './session-store-execution.js';
import { SessionStoreResume } from './session-store-resume.js';
import type {
  ExecutionSaveInput,
  ExecutionStartInput,
  LoadOrCreateInput,
  ManualCompletionResult,
  SkipDetails,
} from './session-store-types.js';
import {
  AgentSessionRecord,
  DEBUG_LOG_FILENAME,
  DIAGNOSTICS_FILENAME,
  ExecutionContext,
  inFlightExecutions,
  stringOptions,
} from './session-store-types.js';
import { asInt, executionPosition, executionResultFields, isDirectory, readJsonObject } from './session-store-util.js';
import { savedOutcomeFields, snapshotsIncludingSave, storedFailure, textField } from './session-store-util.js';
import { writeQuestionRequest } from './session-store-util.js';
import { type GeneratedTitleResult, normalizeRenameTitle, writeGeneratedTitle, writeTitleRecord } from './session-title.js';
import { publishTurnFile } from './turn-files.js';

export class SessionStore extends SessionStoreResume {
  public loadOrCreate(input: LoadOrCreateInput): [AgentSessionRecord, boolean, ExecutionContext] {
    const {
      client,
      model,
      options,
      workspace,
      sessionId,
      stageId,
      stageAttempt,
      executionOrder,
      prompt,
      validateResume,
      humanInput,
    } = input;
    const resumeExecutionId = input.resumeExecutionId ?? null;
    if (resumeExecutionId !== null && sessionId === null) {
      throw new Error('Resuming an execution requires a session.');
    }
    if (sessionId !== null) this.reapOrphanedExecutions(sessionId, 'raise');
    this.ensureSessionIsRunnable(sessionId, input.allowCancelledSibling === true);
    let previous: ExecutionContext | null = null;
    if (resumeExecutionId !== null) {
      previous = this.executionContext(sessionId as string, resumeExecutionId);
      if (previous === null) {
        throw new Error(`Execution ${resumeExecutionId} was not found in session ${sessionId}.`);
      }
    }
    if (previous === null) {
      const context = this.createExecution(
        { client, model, options, sessionId, stageId, stageAttempt, executionOrder, prompt, humanInput },
      );
      return [
        new AgentSessionRecord({ client, model, workspace, options: { ...(options ?? {}) } }),
        true,
        context,
      ];
    }
    const raw = JSON.parse(readFileSync(previous.conversationReadPath, 'utf8')) as unknown;
    const record = AgentSessionRecord.fromJson(raw, { client, model, workspace });
    record.client = this.executionClient(sessionId as string, previous.executionId);
    validateResume?.(record);
    const context = this.createExecution(
      {
        client,
        model,
        options,
        sessionId,
        stageId,
        stageAttempt,
        executionOrder,
        prompt,
        humanInput,
        resumesExecutionId: previous.executionId,
      },
    );
    return [record, false, context];
  }

  /** Start a verify-only execution. It has no prompt and no provider conversation. */
  public openVerifyExecution(sessionId: string, stageId: string): ExecutionContext {
    return this.openUnattendedExecution(sessionId, stageId, 'verify');
  }

  /** Start an unattended execution of the declared `kind`. It has no prompt, client, model, or conversation. */
  public openUnattendedExecution(sessionId: string, stageId: string, kind: string): ExecutionContext {
    this.ensureSessionIsRunnable(sessionId);
    return this.createExecution({ client: '', model: '', options: {}, sessionId, stageId, stageAttempt: null, executionOrder: null, prompt: '', kind });
  }

  public clearVerifyTurn(context: ExecutionContext): void {
    rmSync(this.turnDirectory(context, 1), { recursive: true, force: true });
  }

  public saveExecution(context: ExecutionContext, record: AgentSessionRecord, result: ExecutionSaveInput): void {
    const filePath = path.join(context.directory, 'execution.json');
    if (result.locked === true) {
      this.saveExecutionUnlocked(context, record, result);
      return;
    }
    this.withExecutionLock(filePath, () => {
      this.saveExecutionUnlocked(context, record, result);
    });
  }

  /** Merge fields into a running execution without touching status.json or events. */
  public saveExecutionProgress(
    context: ExecutionContext,
    record: AgentSessionRecord,
    fields: Record<string, unknown>,
  ): void {
    const filePath = path.join(context.directory, 'execution.json');
    this.withExecutionLock(filePath, () => {
      const metadata = readJsonObject(filePath);
      if (metadata.status !== 'running') {
        throw new Error(`Execution ${context.executionId} is not running.`);
      }
      Object.assign(metadata, fields);
      metadata.agent_id = record.agentId;
      writeJsonAtomic(filePath, metadata);
    });
  }

  public clearProcessEndpoint(context: ExecutionContext): void {
    const filePath = path.join(context.directory, 'execution.json');
    this.withExecutionLock(filePath, () => {
      const metadata = readJsonObject(filePath);
      metadata.provider_endpoint = null;
      metadata.provider_pid = null;
      writeJsonAtomic(filePath, metadata);
    });
  }

  public saveTurnResponse(context: ExecutionContext, turn: number, text: string): void {
    this.writeTurnFile(context, { turn, name: 'response.md', text });
  }

  public saveTurnOutcome(context: ExecutionContext, turn: number, outcome: StageOutcome): void {
    this.writeTurnFile(context, { turn, name: 'outcome.json', text: `${JSON.stringify(outcome.toJson(), null, JSON_INDENT)}\n` });
  }

  public saveTurnVerify(context: ExecutionContext, turn: number, report: string): string {
    this.writeTurnFile(context, { turn, name: 'verify.md', text: report });
    return path.posix.join('turns', String(turn).padStart(TURN_PAD_WIDTH, '0'), 'verify.md');
  }

  /** One file of a turn. The caller has checked that `name` is a plain file name. */
  public writeTurnFile(context: ExecutionContext, file: { turn: number; name: string; text: string }): void {
    const { turn, name, text } = file;
    const directory = this.turnDirectory(context, turn);
    mkdirSync(directory, { recursive: true });
    writeFileAtomic(path.join(directory, name), text);
  }

  /** Copy a turn file to the stage artifacts, under the same name. */
  public publishTurnFile(context: ExecutionContext, turn: number, name: string): void {
    publishTurnFile(this.turnDirectory(context, turn), context, name);
  }

  /** Copy the passing turn's report next to the stage artifact. */
  public publishVerifyReport(context: ExecutionContext, turn: number): void {
    this.publishTurnFile(context, turn, VERIFY_ARTIFACT);
  }

  /**
   * Carry a working artifact across verification retries or question replies.
   */
  public carryVerifyArtifact(previousArtifactDirectory: string, context: ExecutionContext, name: string): void {
    const source = path.join(previousArtifactDirectory, name);
    if (name === VERIFY_ARTIFACT || !nonemptyArtifact(source)) return;
    mkdirSync(context.artifactDirectory, { recursive: true });
    copyFileSync(source, path.join(context.artifactDirectory, name));
  }

  public saveProcessMetadata(context: ExecutionContext, info: ProcessStartInfo): void {
    const filePath = path.join(context.directory, 'execution.json');
    this.withExecutionLock(filePath, () => {
      const metadata = readJsonObject(filePath);
      Object.assign(metadata, processMetadataPayload(info));
      writeJsonAtomic(filePath, metadata);
    });
  }

  /**
   * The latest abnormal provider turn of this execution (a start failure, a non-zero exit, a provider-reported
   * error). Separate from `execution.json`, which is frozen once the execution ends.
   */
  public saveDiagnostics(context: ExecutionContext, payload: Record<string, unknown>): void {
    mkdirSync(context.directory, { recursive: true });
    writeJsonAtomic(path.join(context.directory, DIAGNOSTICS_FILENAME), payload);
  }

  public appendDebugLog(context: ExecutionContext, line: string): void {
    try {
      mkdirSync(context.directory, { recursive: true });
      appendFileSync(path.join(context.directory, DEBUG_LOG_FILENAME), `${line}\n`, 'utf8');
    } catch {
      // tracing must never fail a run
    }
  }

  public reapOrphanedExecutions(sessionId: string, onLiveOwner: string, inFlight?: ReadonlySet<string>): void {
    const skip = inFlight ?? inFlightExecutions(sessionId);
    for (const context of this.executionContexts(sessionId)) {
      if (skip?.has(context.executionId)) continue;
      this.reapExecution(context, onLiveOwner);
    }
  }

  public recordProviderEvent(context: ExecutionContext, event: Record<string, unknown>): void {
    const sessionDirectory = path.dirname(path.dirname(context.directory));
    sessionEventLog.recordProviderEvent(this.workspace, sessionDirectory, event);
  }

  public missingCompletionOutputs(context: ExecutionContext, outcome: StageOutcome | null): string[] {
    const sessionDirectory = path.dirname(path.dirname(context.directory));
    const previousStatus = this.readSessionStatusAt(sessionDirectory);
    const workflow = this.loadWorkflow(previousStatus);
    if (workflow === null) return [];
    const workflowId = previousStatus.workflow_id;
    if (
      !shouldPublishOutputs({
        workflowId: typeof workflowId === 'string' ? workflowId : null,
        executionStatus: 'completed',
        outcome,
        workflow,
        stageId: this.stageId(context),
      })
    ) {
      return [];
    }
    const metadata = readJsonObject(path.join(context.directory, 'execution.json'));
    return missingCompletionOutputNames({
      workflow,
      snapshots: this.snapshotList(context.sessionId),
      beforeOrder: asInt(metadata.execution_order),
    });
  }

  /** A run_when skip. The row is terminal from the start: no prompt, no provider, no verify. */
  public recordSkippedExecution(sessionId: string, stageId: string, skip: SkipDetails): ExecutionContext {
    const sessionDirectory = path.join(this.sessionsDirectory, sessionId);
    assertSessionLockHeld(sessionDirectory);
    const order = this.nextExecutionOrder(sessionId);
    const attempt = this.nextStageAttempt(sessionId, stageId);
    const context = openExecutionDirectory(sessionDirectory, sessionId, executionIdFor(order, stageId, attempt));
    const { executionId } = context;
    const previousStatus = this.readSessionStatusAt(sessionDirectory);
    const workflow = this.loadWorkflow(previousStatus);
    const manifest = readSessionManifest(sessionDirectory);
    const timestamp = utcNow();
    const skipRecord = skipRecordOf(skip);
    writeJsonAtomic(
      path.join(context.directory, 'execution.json'),
      skippedExecutionMetadata({ sessionId, executionId, order, stageId, attempt, timestamp, skipRecord }),
    );
    const plan = planExecutionSave({
      executionStatus: 'skipped',
      outcome: null,
      storedError: null,
      stageId,
      executionOrder: order,
      executionId,
      sessionDirectory,
      previousStatus,
      workflow,
      schemaVersion: manifest.schemaVersion,
      manifestStatus: manifest.manifestStatus,
      snapshots: this.snapshotList(sessionId),
      pendingResumes: readPendingResumes(sessionDirectory),
    });
    appendExecutionStarted(sessionDirectory, { timestamp, executionId, stageId }, {
      execution_order: order,
      stage_attempt: attempt,
      client: '',
      model: '',
      resumes_execution_id: null,
      kind: 'skip',
    });
    this.finishExecutionSave({
      context,
      sessionDirectory,
      status: 'skipped',
      outcome: null,
      plan,
      previousStatus,
      timestamp,
      stageId,
      failureReason: null,
      storedError: null,
      extraData: { skip: skipRecord },
    });
    return context;
  }

  public savePrompt(context: ExecutionContext, prompt: string): void {
    writeFileAtomic(path.join(context.directory, 'prompt.md'), prompt);
  }

  /** Save text returned by the model. Never pass Migent error text; a failed turn writes failure.md instead. */
  public saveResponse(context: ExecutionContext, responseText: string): void {
    writeFileAtomic(path.join(context.directory, 'response.md'), responseText);
  }

  /** The session a save writes into; the caller must hold its lock. */
  private lockedSaveSession(context: ExecutionContext): {
    sessionDirectory: string;
    previousStatus: Record<string, unknown>;
    workflow: WorkflowDocument | null;
    manifest: ReturnType<typeof readSessionManifest>;
  } {
    const sessionDirectory = path.dirname(path.dirname(context.directory));
    assertSessionLockHeld(sessionDirectory);
    const previousStatus = this.readSessionStatusAt(sessionDirectory);
    return {
      sessionDirectory,
      previousStatus,
      workflow: this.loadWorkflow(previousStatus),
      manifest: readSessionManifest(sessionDirectory),
    };
  }

  private saveExecutionUnlocked(
    context: ExecutionContext,
    record: AgentSessionRecord,
    result: ExecutionSaveInput,
  ): void {
    const { status, error = null, outcome = null, extra = null } = result;
    const filePath = path.join(context.directory, 'execution.json');
    const metadata = readJsonObject(filePath);
    if (isEndedExecutionStatus(metadata.status)) {
      throw new Error(`Execution ${context.executionId} is immutable after it ended.`);
    }
    const { sessionDirectory, previousStatus, workflow, manifest } = this.lockedSaveSession(context);
    const { stageId, executionOrder } = executionPosition(metadata);
    const timestamp = utcNow();
    const { agentId } = record;
    Object.assign(metadata, executionResultFields({ status, agentId, timestamp, error, outcome, extra }));
    if (outcome?.status === 'question') {
      writeQuestionRequest(context, { stageId: metadata.stage_id, recipient: 'human' }, outcome);
    }
    const { storedError, failureReason } = storedFailure(metadata);
    const plan = planExecutionSave({
      executionStatus: status,
      outcome,
      storedError,
      stageId,
      executionOrder,
      executionId: context.executionId,
      sessionDirectory,
      previousStatus,
      workflow,
      schemaVersion: manifest.schemaVersion,
      manifestStatus: manifest.manifestStatus,
      snapshots: snapshotsIncludingSave(this.snapshotList(context.sessionId), {
        executionId: context.executionId,
        stageId,
        executionOrder,
        status,
        ...savedOutcomeFields(outcome),
        artifactDirectory: context.artifactDirectory,
        failureReason,
      }),
      pendingResumes: readPendingResumes(sessionDirectory),
    });
    writeJsonAtomic(filePath, metadata);
    if (status === 'failed') writeFailureReport(context, metadata, { error: error ?? storedError, catalog: this.catalog });
    this.finishExecutionSave({
      context,
      sessionDirectory,
      status,
      outcome,
      plan,
      previousStatus,
      timestamp,
      stageId,
      failureReason,
      storedError,
      extraData: null,
    });
  }

  /** Events, fold, and sealing after the execution file is final. Shared by saves and skip records. */
  private finishExecutionSave(input: FinishExecutionSaveInput): void {
    const { context, sessionDirectory, plan } = input;
    appendExecutionSaveEvents(input);
    if (plan.manifestStatus !== null) this.rewriteManifestStatus(sessionDirectory, plan.manifestStatus);
    sessionEventLog.commit(this.workspace, sessionDirectory);
    if (plan.sessionStatus === 'completed') publishNextSuggestions(this.workspace, context.sessionId);
    if (plan.outputsMissing.length > 0) throw new OutputsMissing(plan.outputsMissing);
  }

  /**
   * Change a session's display title. Takes no session lock, so it works during a live run. Only
   * title.json is written; readers overlay it and the next lifecycle commit folds it into status.json.
   */
  public rename(
    sessionId: string,
    rawTitle: string,
  ): { sessionId: string; title: string; previousTitle: string | null } {
    const title = normalizeRenameTitle(rawTitle);
    assertSessionId(sessionId);
    const sessionDirectory = path.join(this.sessionsDirectory, sessionId);
    if (!isDirectory(sessionDirectory)) throw new ConfigurationError(`Session ${sessionId} does not exist.`);
    const { previousTitle } = writeTitleRecord(sessionDirectory, title, utcNow());
    return { sessionId, title, previousTitle };
  }

  /**
   * Apply a plugin-generated title. Takes only the title.json lock, like rename, so a rename during
   * generation always wins. Writes nothing when any title record exists.
   */
  public applyGeneratedTitle(
    sessionId: string,
    title: string,
    origin: { plugin: string; invocationId: string },
  ): GeneratedTitleResult {
    assertSessionId(sessionId);
    const sessionDirectory = path.join(this.sessionsDirectory, sessionId);
    if (!isDirectory(sessionDirectory)) throw new ConfigurationError(`Session ${sessionId} does not exist.`);
    return writeGeneratedTitle(sessionDirectory, title, { ...origin, now: utcNow() });
  }

  /**
   * A human marks a stopped workflow session completed. Takes the session lock, so a live run is refused.
   * Publishes what a normal completion would and writes next.json. Plugins run only when the caller opens a
   * plugin scope. Terminal and idempotent.
   */
  public completeManually(sessionId: string): ManualCompletionResult {
    const directory = requireSessionDirectory(this.sessionsDirectory, sessionId);
    const lock = SessionLock.tryAcquire(directory);
    if (lock === null) {
      throw new SessionLockHeldError(
        `Session ${sessionId} is being run by another process. Stop it first with: migent session cancel ${sessionId}`,
      );
    }
    try {
      return this.completeManuallyHeld(sessionId);
    } finally {
      lock.release();
    }
  }

  /** `completeManually` for a caller that holds the lock (a plugin scope); it neither acquires nor releases. */
  public completeManuallyHeld(sessionId: string): ManualCompletionResult {
    const directory = requireSessionDirectory(this.sessionsDirectory, sessionId);
    if (!sessionLockHeldLocally(directory)) {
      throw new ConfigurationError(`Session ${sessionId} is not locked by this process.`);
    }
    assertSessionLockHeld(directory);
    return completeManuallyLocked({
      workspace: this.workspace,
      loadWorkflow: (status) => this.loadWorkflow(status),
      snapshotList: (id) => this.snapshotList(id),
      rewriteManifestStatus: (dir, status) => this.rewriteManifestStatus(dir, status),
    }, sessionId, directory);
  }

  private reapExecution(context: ExecutionContext, onLiveOwner: string): void {
    const filePath = path.join(context.directory, 'execution.json');
    this.withExecutionLock(filePath, () => {
      const metadata = readJsonObject(filePath);
      const decision = classifyOrphanedExecution(metadata, context.directory, this.processInspector);
      if (decision.action === REAP_ALREADY_EXITED) {
        this.failOrphanedExecution(context, metadata, { error: decision.error || '', locked: true });
        return;
      }
      if (decision.action === REAP_STILL_RUNNING || decision.action === REAP_UNVERIFIED) {
        if (onLiveOwner === 'raise') raiseReapDecision(decision);
      }
    });
  }

  private failOrphanedExecution(
    context: ExecutionContext,
    metadata: Record<string, unknown>,
    failure: { error: string; locked: boolean },
  ): void {
    const { error, locked } = failure;
    let record = new AgentSessionRecord(
      { client: textField(metadata.client) ?? legacyClientOf(textField(metadata.provider)) ?? 'unknown', model: typeof metadata.model === 'string' ? metadata.model : 'unknown', workspace: this.workspace, agentId: typeof metadata.agent_id === 'string' ? metadata.agent_id : null, options: stringOptions(metadata.options), status: 'failed' },
    );
    const conversationPath = context.conversationReadPath;
    if (existsSync(conversationPath)) {
      const raw = JSON.parse(readFileSync(conversationPath, 'utf8')) as unknown;
      record = AgentSessionRecord.fromJson(
        raw,
        { client: record.client, model: record.model, workspace: record.workspace },
      );
      record.status = 'failed';
      this.save(record, context);
    }
    // Only the core verify-only kind records a held rerun; another kind fails with no reason and no hold.
    const extra = metadata.kind === 'verify' ? { failure_reason: 'verify_failed' } : null;
    this.saveExecution(context, record, { status: 'failed', error, locked, extra });
  }

  private createExecution(input: ExecutionStartInput): ExecutionContext {
    const { client, model, options, sessionId, stageId, stageAttempt, executionOrder, prompt } = input;
    const { resumesExecutionId = null, kind = null } = input;
    const resolvedSession = sessionId ?? this.allocateLockedSession();
    const order = executionOrder ? executionOrder : this.nextExecutionOrder(resolvedSession);
    const attempt = stageAttempt ? stageAttempt : this.nextStageAttempt(resolvedSession, stageId);
    const executionId = executionIdFor(order, stageId, attempt);
    assertSessionLockHeld(path.join(this.sessionsDirectory, resolvedSession));
    const sessionDirectory = path.join(this.sessionsDirectory, resolvedSession);
    const context = openExecutionDirectory(sessionDirectory, resolvedSession, executionId);
    const { directory } = context;
    createSessionFiles(context);
    if (kind === null) writeFileAtomic(path.join(directory, 'prompt.md'), prompt);
    // Before execution.json: an execution whose prompt carries human input always has its input.json.
    if (input.humanInput) writeExecutionInput(context, stageId, input.humanInput);
    const start = { order, stageId, attempt, kind, client, model, options, resumesExecutionId };
    writeStartedExecution(context, start);
    sessionEventLog.commit(this.workspace, sessionDirectory);
    return context;
  }
}

export type { CancelledReplyOrigin, QuestionAnswerRecord } from './session-store-resume.js';
export type { ExecutionSaveInput, ExecutionStartInput, HumanInput, LoadOrCreateInput, ManualCompletionResult, SessionRecordFallback, SessionRecordInit, SkipDetails } from './session-store-types.js';
export {
  AgentSessionRecord,
  clearInFlightExecution,
  clearInFlightExecutions,
  DEBUG_LOG_FILENAME,
  DIAGNOSTICS_FILENAME,
  ExecutionContext,
  FAILURE_FILENAME,
  noteInFlightExecution,
  stringOptions,
} from './session-store-types.js';
