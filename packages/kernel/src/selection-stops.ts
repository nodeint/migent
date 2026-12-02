import type { WorkflowDocument } from '@nodeint/migent-workflow';

import type { ExecutionSnapshot } from './outputs.js';
import { stageStopFacts } from './resume-stops.js';
import type { BlockResume, ScheduleState } from './selection.js';
import { isHeldReason, latestStageSnapshot, type ReasonClasses, reasonClassOf } from './selection-history.js';
import { firstUnresolvedStop, stageStopsByPrecedence, stopReasonFor, unresolvedStageStops } from './session-status-policy.js';

/** The latest execution is stopped at a stage stop that no resume event has resolved. */
export function unresolvedStageStop(
  latest: ExecutionSnapshot,
  sessionStatus: string,
  resumes: readonly BlockResume[] | null | undefined,
): boolean {
  return firstUnresolvedStop(unresolvedStageStops(latest, latest.executionId, { sessionStatus, resumes })) !== null;
}

export function failedResumed(
  sessionStatus: string,
  executionId: string,
  resumes: readonly BlockResume[] | null | undefined,
): boolean {
  if (sessionStatus !== 'active' || (resumes === null || resumes === undefined)) return false;
  return resumes.some(
    (event) => event.event === 'session.active' && event.executionId === executionId && event.data?.from === 'failed',
  );
}

function unresumedStageFailure(
  latest: ExecutionSnapshot,
  state: Pick<ScheduleState, 'sessionStatus' | 'resumes' | 'reasonClasses'>,
): boolean {
  const { sessionStatus, resumes, reasonClasses } = state;
  return (
    latest.status === 'failed' &&
    !isHeldReason(latest.failureReason, reasonClasses) &&
    !failedResumed(sessionStatus, latest.executionId, resumes)
  );
}

/**
 * The failed latest execution that holds the run: a held rerun outranks a held conversation, and within a class the
 * first stage in `latests` order wins. Its failure reason is the stop reason, so the stop and its execution agree.
 */
function heldFailureOf(
  latests: readonly ExecutionSnapshot[],
  reasonClasses: ReasonClasses | undefined,
): ExecutionSnapshot | null {
  const heldOf = (kind: 'held_rerun' | 'held_conversation') =>
    latests.find((l) => l.status === 'failed' && reasonClassOf(l.failureReason, reasonClasses) === kind);
  return heldOf('held_rerun') ?? heldOf('held_conversation') ?? null;
}

/** The execution behind a held stop: the held failure the scheduler selects among the stages' latest executions. */
export function heldStopExecution(
  workflow: WorkflowDocument,
  snapshots: readonly ExecutionSnapshot[],
  reasonClasses: ReasonClasses | undefined,
): ExecutionSnapshot | null {
  const latests = Object.keys(workflow.stages).flatMap((stageId) => {
    const latest = latestStageSnapshot(snapshots, stageId);
    return latest === null ? [] : [latest];
  });
  return heldFailureOf(latests, reasonClasses);
}

/** The first stop reason, by precedence, that a stage holds; null when no stage is stopped. */
export function idleStopReason(
  workflow: WorkflowDocument,
  snapshots: readonly ExecutionSnapshot[],
  state: ScheduleState,
): string | null {
  const { sessionStatus, resumes, pendingResumes, reasonClasses } = state;
  const stages = Object.keys(workflow.stages).map((stageId) => {
    const latest = latestStageSnapshot(snapshots, stageId);
    return { latest, facts: stageStopFacts(stageId, latest, pendingResumes) };
  });
  const stops = stages.flatMap(({ latest, facts }) =>
    unresolvedStageStops(facts, latest?.executionId ?? null, { sessionStatus, resumes }),
  );
  const stop = stageStopsByPrecedence().find((name) => stops.includes(name));
  if (stop !== undefined) return stopReasonFor(stop);
  const latests = stages.flatMap(({ latest }) => (latest === null ? [] : [latest]));
  const held = heldFailureOf(latests, reasonClasses);
  if (held?.failureReason !== undefined && held.failureReason !== null) return held.failureReason;
  return latests.some((latest) => unresumedStageFailure(latest, { sessionStatus, resumes, reasonClasses })) ? 'stage_failed' : null;
}

/** The latest execution holds its branch: an unresolved stage stop, a verify failure, or an unresumed failure. */
export function stoppedLatest(latest: ExecutionSnapshot, state: Pick<ScheduleState, 'sessionStatus' | 'resumes' | 'reasonClasses'>): boolean {
  const { sessionStatus, resumes } = state;
  if (unresolvedStageStop(latest, sessionStatus, resumes)) return true;
  return latest.status === 'failed' && (
    isHeldReason(latest.failureReason, state.reasonClasses) ||
    !failedResumed(sessionStatus, latest.executionId, resumes)
  );
}
