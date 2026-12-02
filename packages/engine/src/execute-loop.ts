/** Once, loop, and pool dispatch for an opened session, plus the tracking of in-flight dispatches. */
import path from 'node:path';

import { exitCode } from '@nodeint/migent-contracts';
import { cancellationSignal, ConfigurationError, endsScheduling, type ExecutionSnapshot, exitFor, type PendingResumeStop, stageStopStatus, stopReasonFor } from '@nodeint/migent-kernel';
import { heldStopExecution, isHeldReason, latestStageSnapshot, readyStages, type ReasonClasses, reasonClassOf, revisionStop, runnableNow, schedulableStageIds, Stop, version2IdleReason, writeJsonAtomic } from '@nodeint/migent-kernel';
import { clearInFlightExecution, noteInFlightExecution } from '@nodeint/migent-session';
import { isRecord, isWorkflowV2 } from '@nodeint/migent-workflow';

import {
  assertStageDispatchable,
  dispatchExecuteStage,
  executeFinal,
  executeFinalWith,
  type ExecuteResult,
  type ExecuteRun,
  resumeInputs,
  selectedStage,
  text,
} from './dispatch.js';
import { holdsPending } from './plugin-host/holds.js';


/**
 * `scoped`: a `session resume` dispatches its decided stage even though another stage is cancelled. That stage
 * stays cancelled, and the session status says so after the run.
 */
export async function runExecuteOnce(
  run: ExecuteRun,
  stageId: string | null,
  options: { scoped?: boolean } = {},
): Promise<ExecuteResult> {
  const { workspace, store, workflow, sessionId, tasks } = run;
  store.reapOrphanedExecutions(sessionId, 'raise');
  const snapshots = store.executionSnapshots(sessionId);
  const status = store.readSessionStatus(sessionId);
  const sessionStatus = text(status.status);
  const scoped = options.scoped === true && stageId !== null;
  if (!scoped && endsScheduling(sessionStatus)) return executeFinal(status, stopReasonFor(sessionStatus), []);
  if (holdsPending(status)) return executeFinal(status, 'plugin_hold', []);
  const chosen = isWorkflowV2(workflow)
    ? version2OnceStage(run, { snapshots, status: schedulingStatus(status, scoped) }, stageId)
    : version1OnceStage(run, { snapshots, status: schedulingStatus(status, scoped) }, stageId);
  if (typeof chosen !== 'string') return chosen;
  assertStageDispatchable(workspace, workflow, { sessionId, stageId: chosen });
  const stage = await trackDispatch(sessionId, tasks, (note) =>
    dispatchExecuteStage(run, { stageId: chosen, status, snapshots, scoped }, note),
  );
  return onceResult(store.readSessionStatus(sessionId), stage, run.runner.reasonClasses);
}


// Maps the single dispatched stage and the refreshed session status to the pass result.
function onceResult(
  status: Record<string, unknown>,
  stage: Record<string, unknown>,
  classes?: ReasonClasses,
): ExecuteResult {
  const failureReason = text(stage.failure_reason);
  if (isHeldReason(failureReason, classes)) {
    const stopExecutionId = text(stage.execution_id);
    return executeFinalWith(status, failureReason, { stages: [stage], classes, stopExecutionId });
  }
  if (stage.failure_kind === 'quota') return executeFinal(status, 'quota', [stage]);
  const after = text(status.status);
  const stopReason = endsScheduling(after) ? stopReasonFor(after) : 'stage';
  const result = executeFinal(status, stopReason, [stage]);
  const stageStop = stageStopStatus({ outcomeStatus: text(stage.outcome_status) });
  if (stageStop === 'question') {
    result.code = exitFor(stageStop) ?? exitCode('question');
    result.stopReason = 'question';
  }
  if (stopReason === 'stage' && stage.outcome_status !== 'complete' && stage.execution_status !== 'skipped') {
    result.code = (stageStop === null ? null : exitFor(stageStop)) ?? exitCode('blocked');
  }
  return result;
}

/** The executions and session status read at the start of a pass. */
/** A scoped run schedules its decided stage as if the session were active; the other cancelled stages stay put. */
function schedulingStatus(status: Record<string, unknown>, scoped: boolean): Record<string, unknown> {
  return scoped && text(status.status) === 'cancelled' ? { ...status, status: 'active' } : status;
}

interface PassState {
  readonly snapshots: readonly ExecutionSnapshot[];
  readonly status: Record<string, unknown>;
}

function version1OnceStage(
  run: Pick<ExecuteRun, 'workspace' | 'workflow' | 'sessionId' | 'runner'>,
  state: PassState,
  stageId: string | null,
): string | ExecuteResult {
  const { workspace, workflow, sessionId } = run;
  const { snapshots, status } = state;
  const selected = selectedStage(
    workflow,
    snapshots,
    { sessionStatus: text(status.status), ...resumeInputs(workspace, sessionId, run.runner.reasonClasses) },
  );
  if (selected instanceof Stop) {
    const stopExecutionId = idleStopExecution(run, snapshots, selected.reason);
    const classes = run.runner.reasonClasses;
    return executeFinalWith(status, selected.reason, { stages: [], classes, stopExecutionId });
  }
  if (stageId !== null && selected.stageId !== stageId) {
    throw new ConfigurationError(`Stage ${stageId} is not the eligible stage ${selected.stageId}.`);
  }
  if (revisionStop(workflow, snapshots, { stageId: selected.stageId, revisionBaselines: revisionBaselines(status) })) {
    return executeFinal(status, 'revisions_exhausted', []);
  }
  return selected.stageId;
}

function notEligible(stageId: string, first = ''): ConfigurationError {
  return new ConfigurationError(`Stage ${stageId} is not the eligible stage ${first}.`);
}

function version2OnceStage(
  run: Pick<ExecuteRun, 'workspace' | 'workflow' | 'sessionId' | 'runner'>,
  state: PassState,
  stageId: string | null,
): string | ExecuteResult {
  const { workspace, workflow, sessionId } = run;
  const { snapshots, status } = state;
  const inputs = resumeInputs(workspace, sessionId, run.runner.reasonClasses);
  const { resumes } = inputs;
  const schedule = { sessionStatus: text(status.status), revisionBaselines: revisionBaselines(status), ...inputs };
  const schedulable = schedulableStageIds(workflow, snapshots, { ...schedule, verifyTried: new Set() });
  const runnable = runnableNow(workflow, schedulable, {
    running: runningStageIds(snapshots),
    concurrency: workflow.concurrency ?? 1,
    snapshots,
  });
  let chosen: string;
  if (stageId === null) {
    const [next] = runnable;
    if (next === undefined) return idleResult(run, state, schedule);
    chosen = next;
  } else {
    if (unresumedFailure({ snapshots, resumes, classes: run.runner.reasonClasses }, stageId)) {
      return executeFinal(status, 'stage_failed', []);
    }
    if (!schedulable.includes(stageId)) {
      throw notEligible(stageId, runnable[0] ?? readyStages(workflow, snapshots, schedule)[0]);
    }
    chosen = stageId;
  }
  if (revisionStop(workflow, snapshots, { stageId: chosen, revisionBaselines: schedule.revisionBaselines })) {
    return executeFinal(status, 'revisions_exhausted', []);
  }
  return chosen;
}


/**
 * The execution behind an idle held stop: the scheduler's selected latest failure, when it holds the stop reason.
 * A stop chosen by a dispatch names that dispatch's own execution instead.
 */
function idleStopExecution(
  run: Pick<ExecuteRun, 'workflow' | 'runner'>,
  snapshots: readonly ExecutionSnapshot[],
  reason: string,
): string | null {
  const held = heldStopExecution(run.workflow, snapshots, run.runner.reasonClasses);
  return held?.failureReason === reason ? held.executionId : null;
}

// Reports why nothing can run, or fails when the workflow has no eligible stage at all.
function idleResult(
  run: Pick<ExecuteRun, 'workflow' | 'runner'>,
  state: PassState & { readonly stages?: Record<string, unknown>[] },
  schedule: Schedule,
): ExecuteResult {
  const reason = version2IdleReason(run.workflow, state.snapshots, schedule);
  if (reason === 'no eligible stage') throw new ConfigurationError('no eligible stage');
  return executeFinalWith(state.status, reason, {
    stages: state.stages ?? [],
    classes: run.runner.reasonClasses,
    stopExecutionId: idleStopExecution(run, state.snapshots, reason),
  });
}


// True when the stage's latest execution failed (not by verify) and was never resumed from failure.
function unresumedFailure(
  history: { snapshots: readonly ExecutionSnapshot[]; resumes: Resumes; classes?: ReasonClasses },
  stageId: string,
): boolean {
  const { snapshots, resumes, classes } = history;
  const latest = latestStageSnapshot(snapshots, stageId);
  if (latest?.status !== 'failed') return false;
  if (isHeldReason(latest.failureReason, classes)) return false;
  return !resumes.some(
    (event) =>
      event.event === 'session.active' && event.executionId === latest.executionId && event.data?.from === 'failed',
  );
}

type Resumes = ReturnType<typeof resumeInputs>['resumes'];

/** Scheduling inputs shared by the version 2 stage selectors. */
interface Schedule {
  readonly sessionStatus: string;
  readonly revisionBaselines: Record<string, number> | null;
  readonly resumes: Resumes;
  readonly pendingResumes: readonly PendingResumeStop[];
}

/** How far a loop may go, and what earlier dispatches of the run already used. */
export interface LoopLimits {
  readonly maxDispatches: number | null;
  readonly alreadyDispatched?: number;
  readonly verifyTriedSeed?: readonly string[];
  readonly verifyOnlyTriedSeed?: readonly string[];
}

function schedulingInputs(run: ExecuteRun, status: Record<string, unknown>) {
  const { workspace, sessionId, runner } = run;
  return { sessionStatus: text(status.status), ...resumeInputs(workspace, sessionId, runner.reasonClasses) };
}

/** Records a dispatched stage, and returns the final result when it failed with a held reason, else null. */
function heldStopResult(
  run: Pick<ExecuteRun, 'store' | 'sessionId' | 'runner'>,
  stage: Record<string, unknown>,
  stages: Record<string, unknown>[],
): ExecuteResult | null {
  stages.push(stage);
  const reason = text(stage.failure_reason);
  const classes = run.runner.reasonClasses;
  if (!isHeldReason(reason, classes)) return null;
  return executeFinalWith(run.store.readSessionStatus(run.sessionId), reason, {
    stages, classes, stopExecutionId: text(stage.execution_id),
  });
}

function loopSelection(
  run: ExecuteRun,
  status: Record<string, unknown>,
  snapshots: readonly ExecutionSnapshot[],
): ReturnType<typeof selectedStage> {
  if (holdsPending(status)) return new Stop('plugin_hold');
  return selectedStage(run.workflow, snapshots, schedulingInputs(run, status));
}

export async function runExecuteLoop(run: ExecuteRun, limits: LoopLimits): Promise<ExecuteResult> {
  const { store, workflow, sessionId, tasks } = run;
  if (isWorkflowV2(workflow)) return runVersion2Pool(run, limits);
  const stages: Record<string, unknown>[] = [];
  let dispatched = limits.alreadyDispatched ?? 0;
  while (true) {
    cancellationSignal().throwIfCancelled();
    store.reapOrphanedExecutions(sessionId, 'raise');
    const snapshots = store.executionSnapshots(sessionId);
    const status = store.readSessionStatus(sessionId);
    const selected = loopSelection(run, status, snapshots);
    if (selected instanceof Stop) {
      return executeFinalWith(status, selected.reason, {
        stages, classes: run.runner.reasonClasses, stopExecutionId: idleStopExecution(run, snapshots, selected.reason),
      });
    }
    const capped = revisionStop(workflow, snapshots, {
      stageId: selected.stageId, revisionBaselines: revisionBaselines(status),
    });
    if (capped) return executeFinal(status, 'revisions_exhausted', stages);
    if (limits.maxDispatches !== null && dispatched >= limits.maxDispatches) {
      return executeFinal(status, 'dispatch_limit', stages);
    }
    dispatched += 1;
    const dispatchedStage = await trackDispatch(sessionId, tasks, (note) =>
      dispatchExecuteStage(run, { stageId: selected.stageId, status, snapshots }, note),
    );
    const stopped = heldStopResult(run, dispatchedStage, stages);
    if (stopped) return stopped;
  }
}

async function runVersion2Pool(run: ExecuteRun, limits: LoopLimits): Promise<ExecuteResult> {
  const pool = new Version2Pool(run, limits);
  while (true) {
    const result = await pool.pass();
    if (result !== null) return result;
  }
}

type Flight = { promise: Promise<void>; settled: boolean };

/** Dispatches runnable version 2 stages concurrently until the session idles or hits a limit. */
class Version2Pool {
  private readonly stages: Record<string, unknown>[] = [];
  private dispatched: number;
  private readonly verifyTried: Set<string>;
  private readonly verifyOnlyTried: Set<string>;
  private readonly flights: Flight[] = [];
  private readonly errors: unknown[] = [];
  private readonly maxDispatches: number | null;

  constructor(
    private readonly run: ExecuteRun,
    limits: LoopLimits,
  ) {
    this.maxDispatches = limits.maxDispatches;
    this.dispatched = limits.alreadyDispatched ?? 0;
    this.verifyTried = new Set<string>(limits.verifyTriedSeed ?? []);
    this.verifyOnlyTried = new Set<string>(limits.verifyOnlyTriedSeed ?? []);
  }

  // Runs one scheduling pass; returns the final result, or null to keep looping.
  public async pass(): Promise<ExecuteResult | null> {
    const { workspace, store, sessionId } = this.run;
    cancellationSignal().throwIfCancelled();
    await this.observe();
    store.reapOrphanedExecutions(sessionId, 'raise');
    const snapshots = store.executionSnapshots(sessionId);
    const status = store.readSessionStatus(sessionId);
    const sessionStatus = text(status.status);
    const stopped = await this.settleStop(status);
    if (stopped) return stopped;
    const capped = await this.settleCeiling();
    if (capped) return capped;
    const inputs = resumeInputs(workspace, sessionId, this.run.runner.reasonClasses);
    const schedule = { sessionStatus, revisionBaselines: revisionBaselines(status), ...inputs };
    this.startRunnable({ snapshots, status }, schedule);
    const cappedAfterStart = await this.settleCeiling();
    if (cappedAfterStart) return cappedAfterStart;
    if (this.flights.length === 0) return idleResult(this.run, { snapshots, status, stages: this.stages }, schedule);
    await Promise.race(this.flights.map((flight) => flight.promise));
    return null;
  }

  // A cancelled session or a plugin hold dispatches nothing new. In-flight stages finish, then the run ends.
  private async settleStop(status: Record<string, unknown>): Promise<ExecuteResult | null> {
    const cancelled = text(status.status) === 'cancelled';
    if (!cancelled && !holdsPending(status)) return null;
    await this.settleAll();
    if (cancelled) return executeFinal(status, 'cancelled', []);
    await this.observe();
    return executeFinal(this.run.store.readSessionStatus(this.run.sessionId), 'plugin_hold', this.stages);
  }

  // Starts as many runnable stages as concurrency and the dispatch ceiling allow.
  private startRunnable(state: PassState, schedule: Schedule): void {
    const { workspace, workflow, sessionId } = this.run;
    const { snapshots } = state;
    const room = (this.maxDispatches ?? Number.POSITIVE_INFINITY) - this.dispatched;
    if (room <= 0) return;
    const { verifyTried, verifyOnlyTried } = this;
    const schedulable = schedulableStageIds(workflow, snapshots, { ...schedule, verifyTried, verifyOnlyTried });
    const running = runningStageIds(snapshots);
    const cap = Math.min(workflow.concurrency ?? 1, running.length + room);
    const starting = runnableNow(workflow, schedulable, { running, concurrency: cap, snapshots });
    if (starting.length === 0) return;
    const started = schedule.sessionStatus === 'blocked'
      ? { snapshots, status: reactivateBlockedSession(workspace, sessionId, state.status) }
      : state;
    for (const stageId of starting) this.startStage(stageId, started);
  }

  private startStage(stageId: string, state: PassState): void {
    const { sessionId, tasks } = this.run;
    const { status, snapshots } = state;
    const flight: Flight = { promise: Promise.resolve(), settled: false };
    flight.promise = trackDispatch(sessionId, tasks, (note) =>
      dispatchExecuteStage(this.run, { stageId, status, snapshots }, note),
    )
      .then((stage) => {
        this.stages.push(stage);
        const held = reasonClassOf(text(stage.failure_reason), this.run.runner.reasonClasses);
        if (held === 'held_conversation') this.verifyTried.add(stageId);
        if (held === 'held_rerun') this.verifyOnlyTried.add(stageId);
      })
      .catch((error: unknown) => {
        this.errors.push(error);
      })
      .finally(() => {
        flight.settled = true;
      });
    this.flights.push(flight);
    this.dispatched += 1;
  }

  private observe(): Promise<void> {
    return observeFlights(this.flights, this.errors);
  }

  private async settleAll(): Promise<void> {
    await Promise.allSettled(this.flights.map((flight) => flight.promise));
  }

  private async settleCeiling(): Promise<ExecuteResult | null> {
    if (this.maxDispatches === null || this.dispatched < this.maxDispatches) return null;
    await this.settleAll();
    await this.observe();
    const { verifyTried, verifyOnlyTried } = this;
    return dispatchLimitResult(this.run, { verifyTried, verifyOnlyTried }, this.stages);
  }
}

// Rethrows the first dispatch error once every flight settles; otherwise drops settled flights.
async function observeFlights(
  flights: { promise: Promise<void>; settled: boolean }[],
  errors: readonly unknown[],
): Promise<void> {
  const [error] = errors;
  if (error !== undefined) {
    await Promise.allSettled(flights.map((flight) => flight.promise));
    throw error;
  }
  for (let index = flights.length - 1; index >= 0; index -= 1) {
    if (flights[index].settled) flights.splice(index, 1);
  }
}

// Builds the final result once the dispatch ceiling is reached and every flight has settled.
function dispatchLimitResult(
  run: ExecuteRun,
  tried: { verifyTried: ReadonlySet<string>; verifyOnlyTried: ReadonlySet<string> },
  stages: Record<string, unknown>[],
): ExecuteResult {
  const { workspace, store, workflow, sessionId } = run;
  const { verifyTried, verifyOnlyTried } = tried;
  const endStatus = store.readSessionStatus(sessionId);
  const endSnapshots = store.executionSnapshots(sessionId);
  const endSession = text(endStatus.status);
  const endBaselines = revisionBaselines(endStatus);
  const endInputs = resumeInputs(workspace, sessionId, run.runner.reasonClasses);
  const endSchedule = { sessionStatus: endSession, revisionBaselines: endBaselines, ...endInputs };
  const remaining = schedulableStageIds(workflow, endSnapshots, { ...endSchedule, verifyTried, verifyOnlyTried });
  if (remaining.length > 0) return executeFinal(endStatus, 'dispatch_limit', stages);
  const reason = version2IdleReason(workflow, endSnapshots, endSchedule);
  if (reason === 'no eligible stage') return executeFinal(endStatus, 'dispatch_limit', stages);
  return executeFinalWith(endStatus, reason, {
    stages, classes: run.runner.reasonClasses, stopExecutionId: idleStopExecution(run, endSnapshots, reason),
  });
}

const BLOCKED_STATUS_FIELDS: ReadonlySet<string> = new Set([
  'blocked_by_execution_id',
  'blocked_by_execution_ids',
  'blocked_by_stage_id',
  'blocker',
  'terminal_execution_id',
]);

// Marks a blocked session active again because a stage is about to start; returns the written status.
function reactivateBlockedSession(
  workspace: string,
  sessionId: string,
  status: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const kept = Object.entries(status).filter(([key]) => !BLOCKED_STATUS_FIELDS.has(key));
  const active: Record<string, unknown> = { ...Object.fromEntries(kept) };
  active.status = 'active';
  writeJsonAtomic(path.join(workspace, '.migent', 'sessions', sessionId, 'status.json'), active);
  return active;
}

function runningStageIds(snapshots: readonly ExecutionSnapshot[]): string[] {
  const ids: string[] = [];
  for (const snapshot of snapshots) {
    if (snapshot.status === 'running' && !ids.includes(snapshot.stageId)) ids.push(snapshot.stageId);
  }
  return ids;
}

function revisionBaselines(status: Record<string, unknown>): Record<string, number> | null {
  const raw = status.revision_baselines;
  if (!isRecord(raw)) return null;
  const baselines: Record<string, number> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === 'number') baselines[key] = value;
  }
  return baselines;
}

export function trackDispatch(
  sessionId: string,
  tasks: Map<string, Promise<unknown>>,
  run: (note: (executionId: string) => void) => Promise<Record<string, unknown>>,
): Promise<Record<string, unknown>> {
  let executionId: string | null = null;
  let resolveTask: (value: Record<string, unknown>) => void = () => {};
  let rejectTask: (error: unknown) => void = () => {};
  const task = new Promise<Record<string, unknown>>((resolve, reject) => {
    resolveTask = resolve;
    rejectTask = reject;
  });
  void (async () => {
    try {
      resolveTask(
        await run((id) => {
          executionId = id;
          noteInFlightExecution(sessionId, id);
          tasks.set(id, task);
        }),
      );
    } catch (error) {
      rejectTask(error);
    }
  })();
  return task.finally(() => {
    if (executionId === null) return;
    tasks.delete(executionId);
    clearInFlightExecution(sessionId, executionId);
  });
}

export function startTracked<T>(
  track: { sessionId: string; executionId: string; tasks: Map<string, Promise<unknown>> },
  start: () => Promise<T>,
): Promise<T> {
  const { sessionId, executionId, tasks } = track;
  noteInFlightExecution(sessionId, executionId);
  // Resolve first so every id is noted before any resume can reap.
  const task = Promise.resolve()
    .then(start)
    .finally(() => {
      tasks.delete(executionId);
      clearInFlightExecution(sessionId, executionId);
    });
  tasks.set(executionId, task);
  return task;
}
