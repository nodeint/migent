import { constants as osConstants } from 'node:os';

import { exitCode } from '@nodeint/migent-contracts';
import { CancellationRequested, raiseCancellation, resetCancellation } from '@nodeint/migent-kernel';
import { ConfigurationError, OutputsMissing } from '@nodeint/migent-kernel';
import { endsScheduling, exitFor, log, stageStopStatus, stopReasonFor } from '@nodeint/migent-kernel';
import { type ReasonClasses, reasonClassOf } from '@nodeint/migent-kernel';
import { clearInFlightExecutions, isSessionLockLost, SessionLockHeldError, SessionStore } from '@nodeint/migent-session';
import { isRoleStage, isWorkflowV2, type WorkflowDocument } from '@nodeint/migent-workflow';

import { type AgentToolRunner, type RunResult } from './agent-runner.js';
import {
  assertStageDispatchable,
  dispatchExecuteStage,
  executeFinal,
  executeFinalWith,
  type ExecuteResult,
  type ExecuteRun,
  PendingStageReply,
  stageFinishLine,
  text,
} from './dispatch.js';
import { runExecuteLoop, runExecuteOnce, startTracked, trackDispatch } from './execute-loop.js';
import { unattendedExecutionKind } from './execute-reply.js';
import { type ExecuteRequest, HeldSession, openExecuteSession } from './execute-session.js';
import { PLUGIN_HOLD_STOP } from './execute-state.js';
import { logHostProblem, type PluginHost } from './plugin-host/dispatch.js';
import { holdsPending } from './plugin-host/holds.js';
import { withPluginScope } from './plugin-host/scope.js';
import { judgeCancelled } from './resume-reopen.js';
import { runUnattendedStage } from './unattended.js';
import { runVerifyOnlyStage } from './verify-only.js';

export type { ExecuteResult } from './dispatch.js';
export { EXECUTE_EXIT_CODES } from './dispatch.js';
export type { ExecuteRequest } from './execute-session.js';

export const DEFAULT_MAX_DISPATCHES = 20;

export async function executeNamedWorkflow(
  workspace: string,
  request: ExecuteRequest,
  runner?: AgentToolRunner,
): Promise<ExecuteResult> {
  const held = new HeldSession();
  try {
    return await executeLocked(workspace, request, { held, runner });
  } catch (error) {
    if (!(error instanceof SessionLockHeldError) && !isSessionLockLost(error)) throw error;
    // Same shape as any other plain Error in the run: stderr message, exit 2.
    process.stderr.write(`migent: ${error.message}\n`);
    return {
      code: 2,
      status: '',
      stopReason: 'configuration',
      sessionId: request.sessionId ?? '',
      latestDecision: null,
      latestExecutionId: null,
      outputs: {},
      stages: [],
    };
  } finally {
    if (held.sessionId) clearInFlightExecutions(held.sessionId);
    held.lock?.release();
    resetCancellation();
  }
}

async function executeLocked(
  workspace: string,
  request: ExecuteRequest,
  session: { held: HeldSession; runner?: AgentToolRunner },
): Promise<ExecuteResult> {
  const { held, runner: activeRunner } = session;
  if (activeRunner === undefined) {
    throw new ConfigurationError('A client registry is required to run a workflow.');
  }
  const {registry} = activeRunner;
  const limits = dispatchLimits(request);
  const store = new SessionStore(workspace);
  const opened = await openExecuteSession(
    workspace, request, { held, registry, store, pluginRegistry: activeRunner.pluginRegistry },
  );
  if (opened.kind === 'final') return opened.result;
  const { sessionId, workflow, workflowId, stageReply, resumeCancelled, reopenLatestCancelled } = opened;
  const removeSignalHandlers = installSignalHandlers(held);
  const tasks = new Map<string, Promise<unknown>>();
  const run: ExecuteRun = {
    workspace, store, workflow, workflowId, sessionId, runner: activeRunner, tasks, reply: stageReply,
  };
  const opts = { limits, resumeCancelled, reopenLatestCancelled, scoped: request.resumeTarget === true };
  const runHosted = async (host: PluginHost): Promise<ExecuteResult> => {
    try {
      return heldResult(store, await runWithHooks(
        { host, runner: activeRunner }, opened.started, () => runOpened(run, opts),
      ));
    } catch (error) {
      return await settleFailedRun(host, error, { store, sessionId, tasks });
    }
  };
  try {
    return await withPluginScope(
      { workspace, sessionId },
      { selection: opened.plugins, plugins: activeRunner.pluginRegistry, clients: activeRunner.registry },
      runHosted,
    );
  } finally {
    removeSignalHandlers();
  }
}

/** Maps a failed run to its result. A run that ended by cancellation still did work, so `session.stopped` settles. */
async function settleFailedRun(
  host: PluginHost,
  error: unknown,
  scope: { store: SessionStore; sessionId: string; tasks: Map<string, Promise<unknown>> },
): Promise<ExecuteResult> {
  const result = await handleExecuteError(error, scope);
  await host.finish({ fireStopped: true }).catch(logHostProblem);
  return result;
}

/**
 * Runs scheduling with plugin hooks active. After scheduling ends `session.stopped` fires, and every invocation
 * settles before the caller releases the session lock.
 */
async function runWithHooks(
  scope: { host: PluginHost; runner: AgentToolRunner },
  started: boolean,
  schedule: () => Promise<ExecuteResult>,
): Promise<ExecuteResult> {
  const { host, runner } = scope;
  if (started) host.fireSessionStarted();
  const previous = { interceptors: runner.interceptors, lifecycle: runner.lifecycle };
  runner.interceptors = host.interceptors();
  runner.lifecycle = host.lifecycle();
  let result: ExecuteResult;
  try {
    result = await schedule();
  } finally {
    runner.interceptors = previous.interceptors;
    runner.lifecycle = previous.lifecycle;
  }
  await host.finish({ fireStopped: true });
  return result;
}

/** The result and exit code follow the committed status: an unresolved plugin hold ends the run with exit 1. */
function heldResult(store: SessionStore, result: ExecuteResult): ExecuteResult {
  if (result.sessionId === '' || result.stopReason === 'configuration' || result.stopReason === 'cancelled') return result;
  const status = store.readSessionStatus(result.sessionId);
  if (!holdsPending(status)) return result;
  // A hold outranks a clean finish and the dispatch ceiling. Stage failures, questions and quota keep their exit.
  const outranked = result.code === 0 || result.stopReason === 'dispatch_limit';
  if (!outranked) return { ...result, status: text(status.status) };
  return { ...result, code: exitCode('blocked'), stopReason: PLUGIN_HOLD_STOP, status: text(status.status) };
}

// Sends a pending reply, reopens cancelled executions when asked, then dispatches onward.
async function runOpened(
  run: ExecuteRun,
  opened: {
    limits: ReturnType<typeof dispatchLimits>;
    resumeCancelled: boolean;
    reopenLatestCancelled: boolean;
    scoped: boolean;
  },
): Promise<ExecuteResult> {
  const { limits, resumeCancelled, reopenLatestCancelled, scoped } = opened;
  const stageJsons = await sendStageReply(run);
  if (resumeCancelled) {
    const reopening = { ...limits, reopenLatestCancelled, onlyStage: scoped ? limits.stageId : null };
    const resumed = await resumeReopenedExecutions(run, reopening, stageJsons);
    if (resumed !== null) return resumed;
  }
  return await continueAfterReply(run, { ...limits, resumeTarget: scoped }, stageJsons);
}

// Sends a pending stage reply first, so a cancelled sibling cannot end the command or fold the session blocked.
async function sendStageReply(run: ExecuteRun): Promise<Record<string, unknown>[]> {
  const { workspace, store, workflow, workflowId, sessionId, runner, tasks, reply: stageReply } = run;
  if (stageReply === null) return [];
  const replySnapshots = store.executionSnapshots(sessionId);
  const replyStatus = store.readSessionStatus(sessionId);
  assertStageDispatchable(workspace, workflow, { sessionId, stageId: stageReply.stageId });
  return [
    await trackDispatch(sessionId, tasks, (note) =>
      dispatchExecuteStage(
        { workspace, workflow, workflowId, sessionId, runner, reply: stageReply },
        { stageId: stageReply.stageId, status: replyStatus, snapshots: replySnapshots },
        note,
      ),
    ),
  ];
}

// A reply that ended in a held conversation stops the run when the workflow is not a version 2 pool or is scoped.
function heldReplyStop(
  run: ExecuteRun,
  replyResult: Record<string, unknown> | undefined,
  scope: { singleStage: boolean; stageJsons: Record<string, unknown>[] },
): ExecuteResult | null {
  const classes = run.runner.reasonClasses;
  const reason = text(replyResult?.failure_reason);
  if (reasonClassOf(reason, classes) !== 'held_conversation') return null;
  if (isWorkflowV2(run.workflow) && !scope.singleStage) return null;
  return executeFinalWith(run.store.readSessionStatus(run.sessionId), reason, {
    stages: scope.stageJsons, classes, stopExecutionId: text(replyResult?.execution_id),
  });
}

/** The stage whose reply ended in a held conversation: it does not take a repair turn again in this run. */
function heldReplyStages(run: ExecuteRun, replyResult: Record<string, unknown> | undefined): string[] {
  const held = reasonClassOf(text(replyResult?.failure_reason), run.runner.reasonClasses) === 'held_conversation';
  return held && run.reply !== null ? [run.reply.stageId] : [];
}

// Stops after a sent reply when the run is scoped to it, else dispatches onward.
async function continueAfterReply(
  run: ExecuteRun,
  limits: { stageId: string | null; once: boolean; maxDispatches: number | null; resumeTarget?: boolean },
  stageJsons: Record<string, unknown>[],
): Promise<ExecuteResult> {
  const { store, sessionId, reply: stageReply } = run;
  const { stageId, once, maxDispatches } = limits;
  const singleStage = once || stageId !== null;
  const replySent = stageReply !== null && stageReply.consumed;
  const replyResult = replySent ? stageJsons[0] : undefined;
  const held = heldReplyStop(run, replyResult, { singleStage, stageJsons });
  if (held !== null) return held;
  if (replySent && singleStage) {
    return replyStopResult(store.readSessionStatus(sessionId), replyResult, stageJsons);
  }
  const continued = singleStage
    ? await runExecuteOnce(run, stageId, { scoped: limits.resumeTarget === true })
    : await runExecuteLoop(run, {
        maxDispatches,
        alreadyDispatched: replySent ? 1 : 0,
        verifyTriedSeed: heldReplyStages(run, replyResult),
        verifyOnlyTriedSeed: [],
      });
  if (stageJsons.length > 0) continued.stages = [...stageJsons, ...continued.stages];
  return continued;
}

// Reads and validates the stage, once, and dispatch-ceiling options of a request.
function dispatchLimits(
  request: ExecuteRequest,
): { stageId: string | null; once: boolean; maxDispatches: number | null } {
  const stageId = request.stageId ?? null;
  const once = request.once ?? false;
  const maxDispatches =
    request.maxDispatches === undefined ? DEFAULT_MAX_DISPATCHES : request.maxDispatches;
  if (!once && maxDispatches !== null && maxDispatches < 1) {
    throw new ConfigurationError('--max-dispatches must be at least 1.');
  }
  return { stageId, once, maxDispatches };
}

// Routes SIGINT, SIGTERM, and lock cancel requests to cooperative cancellation. Returns the uninstaller.
function installSignalHandlers(held: HeldSession): () => void {
  const onSigint = () => {
    try {
      raiseCancellation(osConstants.signals.SIGINT);
    } catch {
      // The flag stays set; the command loop observes it.
    }
  };
  const onSigterm = () => {
    try {
      raiseCancellation(osConstants.signals.SIGTERM);
    } catch {
      // The flag stays set; the command loop observes it.
    }
  };
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);
  held.lock?.onCancelRequest(onSigint);
  return () => {
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);
  };
}

// Builds the result when a sent reply ends a single-stage run.
function replyStopResult(
  status: Record<string, unknown>,
  replyResult: Record<string, unknown> | undefined,
  stageJsons: Record<string, unknown>[],
): ExecuteResult {
  if (replyResult?.failure_kind === 'quota') return executeFinal(status, 'quota', stageJsons);
  const after = text(status.status);
  const stopReason = endsScheduling(after) ? stopReasonFor(after) : 'stage';
  const result = executeFinal(status, stopReason, stageJsons);
  if (stageStopStatus({ outcomeStatus: text(replyResult?.outcome_status) }) === 'question') {
    result.code = exitFor('question') ?? exitCode('question');
    result.stopReason = 'question';
  }
  if (stopReason === 'stage' && stageJsons.some((item) => item.outcome_status !== 'complete' && item.execution_status !== 'skipped')) result.code = unfinishedStageExit(stageJsons);
  return result;
}

/** The exit code for stages that did not complete: a question wins over any other stop, else the blocked exit. */
function unfinishedStageExit(stages: readonly { outcome_status?: unknown }[]): number {
  const asked = stages.some((item) => stageStopStatus({ outcomeStatus: text(item.outcome_status) }) === 'question');
  return exitFor(asked ? 'question' : 'blocked') ?? exitCode('blocked');
}

// Maps an execute failure to its final result, or rethrows it.
async function handleExecuteError(
  error: unknown,
  scope: { store: SessionStore; sessionId: string; tasks: Map<string, Promise<unknown>> },
): Promise<ExecuteResult> {
  const { store, sessionId, tasks } = scope;
  if (error instanceof CancellationRequested) {
    await Promise.allSettled([...tasks.values()]);
    log(error.message);
    return executeFinal(store.readSessionStatus(sessionId), 'cancelled', []);
  }
  if (error instanceof OutputsMissing) {
    process.stderr.write(`migent: ${error.message}\n`);
    return executeFinal(store.readSessionStatus(sessionId), 'outputs_missing', []);
  }
  // ConfigurationError stays an exception. Callers map it to exit 2, matching Python.
  if (error instanceof ConfigurationError) throw error;
  if (error instanceof Error && !hasErrorCode(error)) {
    process.stderr.write(`migent: ${error.message}\n`);
    return {
      code: 2,
      status: '',
      stopReason: 'configuration',
      sessionId,
      latestDecision: null,
      latestExecutionId: null,
      outputs: {},
      stages: [],
    };
  }
  throw error;
}

interface ReopenLimits {
  once: boolean;
  stageId: string | null;
  maxDispatches: number | null;
  reopenLatestCancelled: boolean;
  /** Judge and reopen only this stage's cancelled executions (`session resume`). */
  onlyStage: string | null;
}

/**
 * Reopens cancelled executions and runs them to their next stop. Returns a final result, or null when
 * the caller should go on dispatching.
 */
async function resumeReopenedExecutions(
  run: ExecuteRun,
  limits: ReopenLimits,
  stageJsons: Record<string, unknown>[],
): Promise<ExecuteResult | null> {
  const { store, sessionId } = run;
  const { reopenLatestCancelled } = limits;
  // Every verdict is decided before anything changes: an `ask` leaves its execution exactly as it was.
  const verdicts = await judgeCancelled(run, reopenLatestCancelled, limits.onlyStage);
  for (const item of verdicts.fresh) store.supersedeCancelled(sessionId, item.stageId, { text: item.reply, origin: 'cut_off' });
  const scope = { skip: verdicts.skip, onlyStage: limits.onlyStage };
  const reopened = store.reopenCancelledExecutions(sessionId, reopenLatestCancelled, scope);
  stageJsons.push(...(await dispatchFreshAttempts(run, verdicts.fresh)));
  const scoped = reopenLatestCancelled || verdicts.skip.size > 0 || limits.onlyStage !== null;
  if (reopened.length === 0 && scoped) return null;
  for (const item of reopened) {
    log(`session ${sessionId} was cancelled during ${item.executionId}. Resuming that execution.`);
  }
  const continued = await continueReopened(run, reopened);
  stageJsons.push(...logReopenedFinishes(run, reopened, continued));
  const classes = run.runner.reasonClasses;
  const stopped = reopenedStopResult(store.readSessionStatus(sessionId), limits, { continued, stageJsons, classes });
  if (stopped !== null) return stopped;
  if (reopenLatestCancelled) return null;
  return await dispatchAfterReopen(run, limits.maxDispatches, { reopened, continued, stageJsons });
}

/**
 * A cancelled execution whose resume expired and whose action is `fresh` stays cancelled and superseded. Its stage
 * starts a new attempt in a new conversation, carrying the cut-off turn.
 */
async function dispatchFreshAttempts(
  run: ExecuteRun,
  fresh: readonly { executionId: string; stageId: string; reply: string }[],
): Promise<Record<string, unknown>[]> {
  const { store, sessionId, tasks } = run;
  const started: Record<string, unknown>[] = [];
  for (const item of fresh) {
    const reply = new PendingStageReply(item.stageId, item.reply);
    const status = store.readSessionStatus(sessionId);
    const snapshots = store.executionSnapshots(sessionId);
    const target = { stageId: item.stageId, status, snapshots, judgedFresh: item.executionId };
    const dispatch = (note: (executionId: string) => void) => dispatchExecuteStage({ ...run, reply }, target, note);
    started.push(await trackDispatch(sessionId, tasks, dispatch));
  }
  return started;
}

// Returns the final result when the reopened executions end the command, else null.
function reopenedStopResult(
  status: Record<string, unknown>,
  limits: ReopenLimits,
  finished: { continued: readonly RunResult[]; stageJsons: Record<string, unknown>[]; classes?: ReasonClasses },
): ExecuteResult | null {
  const { continued, stageJsons } = finished;
  const singleStage = limits.once || limits.stageId !== null;
  const after = text(status.status);
  const { classes } = finished;
  // A held rerun outranks a held conversation, as in the stop order.
  const heldOf = (kind: 'held_rerun' | 'held_conversation') =>
    continued.find((item) => reasonClassOf(item.failure_reason, classes) === kind);
  const held = heldOf('held_rerun') ?? heldOf('held_conversation');
  if (held !== undefined) {
    return executeFinalWith(status, held.failure_reason, {
      stages: stageJsons, classes, stopExecutionId: held.execution_id,
    });
  }
  if (continued.some((item) => item.failure_kind === 'quota') && singleStage) {
    return executeFinal(status, 'quota', stageJsons);
  }
  // A cancelled session stops here for one stage. A blocked sibling still needs dispatch.
  if (limits.reopenLatestCancelled || !(singleStage || endsScheduling(after))) return null;
  const stopReason = endsScheduling(after) ? stopReasonFor(after) : 'stage';
  const result = executeFinal(status, stopReason, stageJsons);
  if (stopReason === 'stage' && continued.some((item) => item.outcome_status !== 'complete' && item.execution_status !== 'skipped')) result.code = unfinishedStageExit(continued);
  return result;
}

// Dispatches onward after the reopened executions finished without stopping the command.
async function dispatchAfterReopen(
  run: ExecuteRun,
  maxDispatches: number | null,
  resumed: {
    reopened: readonly { executionId: string; stageId: string }[];
    continued: readonly RunResult[];
    stageJsons: Record<string, unknown>[];
  },
): Promise<ExecuteResult> {
  const { reply: stageReply } = run;
  const { reopened, continued, stageJsons } = resumed;
  const rest = await runExecuteLoop(run, {
    maxDispatches,
    alreadyDispatched: stageReply !== null && stageReply.consumed ? 1 : 0,
    verifyTriedSeed: reasonClassOf(text(stageJsons[0]?.failure_reason), run.runner.reasonClasses) === 'held_conversation'
      && stageReply !== null ? [
      stageReply.stageId,
    ] : [],
    verifyOnlyTriedSeed: reopened
      .filter((item, index) => reasonClassOf(continued[index]?.failure_reason, run.runner.reasonClasses) === 'held_rerun')
      .map((item) => item.stageId),
  });
  rest.stages = [...stageJsons, ...rest.stages];
  return rest;
}

// Runs every reopened execution to its next stop; rethrows the first rejection.
async function continueReopened(
  run: ExecuteRun,
  reopened: readonly { executionId: string; stageId: string }[],
): Promise<RunResult[]> {
  const settled = await Promise.allSettled(reopened.map((item) => trackReopenedExecution(run, item)));
  const rejected = settled.find((item) => item.status === 'rejected');
  if (rejected && rejected.status === 'rejected') throw rejected.reason;
  return settled.flatMap((item) => (item.status === 'fulfilled' ? [item.value] : []));
}

function trackReopenedExecution(run: ExecuteRun, item: { executionId: string; stageId: string }): Promise<RunResult> {
  const { sessionId, tasks } = run;
  return startTracked({ sessionId, executionId: item.executionId, tasks }, () => continueReopenedExecution(run, item));
}

// A reopened verify-only execution reruns its verify; any other continues its cancelled turn.
function continueReopenedExecution(
  run: ExecuteRun,
  item: { executionId: string; stageId: string },
): Promise<RunResult> {
  const { workspace, workflow, sessionId, runner: activeRunner } = run;
  const kind = unattendedExecutionKind(workspace, sessionId, item.executionId);
  if (kind === null) return activeRunner.continueCancelled(workspace, sessionId, item.executionId);
  if (kind !== 'verify') {
    return runUnattendedStage({
      workspace, sessionId, stage: unattendedStage(workflow, item.stageId), kind,
      verifyRunner: activeRunner.verifyRunner, lifecycle: activeRunner.lifecycle, clients: activeRunner.registry,
      ...(activeRunner.interceptors === undefined ? {} : { interceptors: activeRunner.interceptors }),
      executionId: item.executionId,
    });
  }
  return runVerifyOnlyStage({
    workspace,
    sessionId,
    stage: verifyOnlyStage(workflow, item.stageId),
    verifyRunner: activeRunner.verifyRunner,
    clients: activeRunner.registry,
    ...(activeRunner.interceptors === undefined ? {} : { interceptors: activeRunner.interceptors }),
    executionId: item.executionId,
  });
}

// Logs each reopened execution's finish line; returns their stage JSONs.
function logReopenedFinishes(
  run: ExecuteRun,
  reopened: readonly { executionId: string; stageId: string }[],
  continued: readonly RunResult[],
): Record<string, unknown>[] {
  const { workspace, sessionId } = run;
  const stageJsons: Record<string, unknown>[] = [];
  for (let index = 0; index < reopened.length; index += 1) {
    const item = reopened[index];
    const result = continued[index];
    const outcome =
      reasonClassOf(result.failure_reason, run.runner.reasonClasses) === 'held_rerun'
        ? 'verify_failed'
        : result.outcome_status ||
          (result.failure_reason || result.failure_kind || result.execution_status === 'failed'
            ? 'failed'
            : 'finished');
    log(
      stageFinishLine(
        { workspace, sessionId },
        { stageId: item.stageId || 'stage', executionId: item.executionId },
        { outcome, decision: result.outcome_decision || '' },
      ),
    );
    stageJsons.push(runResultJson(result));
  }
  return stageJsons;
}

function unattendedStage(workflow: WorkflowDocument, stageId: string) {
  const stage = workflow.stages[stageId];
  if (stage === undefined) throw new ConfigurationError(`Stage ${stageId} was not found.`);
  return stage;
}

function verifyOnlyStage(workflow: WorkflowDocument, stageId: string) {
  const stage = workflow.stages[stageId];
  if (stage === undefined || isRoleStage(stage)) {
    throw new ConfigurationError(`Stage ${stageId} has no verify-only runner.`);
  }
  return stage;
}

function runResultJson(result: RunResult): Record<string, unknown> {
  return {
    agent_id: result.agent_id,
    options: { ...result.options },
    session_id: result.session_id,
    execution_id: result.execution_id,
    artifact_directory: result.artifact_directory,
    failure_reason: result.failure_reason,
    failure_kind: result.failure_kind,
    reset_at: result.reset_at,
    client: result.client,
    outcome_status: result.outcome_status,
    outcome_decision: result.outcome_decision,
    session_status: result.session_status,
    response: result.response,
    execution_status: result.execution_status ?? '',
  };
}

function hasErrorCode(error: Error): boolean {
  return 'code' in error && typeof (error as { code?: unknown }).code === 'string';
}

/** The reply prompt names a lone question; several questions are spelled out in the formatted answers. */
