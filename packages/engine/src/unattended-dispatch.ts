import { log, VERIFY_FAILED } from '@nodeint/migent-kernel';
import { isRoleStage, type RoleStageSpec, type StageSpec } from '@nodeint/migent-workflow';

import type { AgentToolRunner } from './agent-runner.js';
import { stageFinishLine } from './stage-lines.js';
import { runUnattendedStage, unattendedKindOf } from './unattended.js';
import { runVerifyOnlyStage } from './verify-only.js';

/**
 * Runs a stage that has no role: an unattended stage, else a verify-only stage. Null for a role stage, returned
 * without a tick so a role stage's dispatch keeps its timing.
 */
export function dispatchRoleless(
  run: { workspace: string; sessionId: string; runner: AgentToolRunner },
  stage: StageSpec,
  onExecution?: (executionId: string) => void,
): Promise<Record<string, unknown>> | null {
  if (isRoleStage(stage)) return null;
  return dispatchRolelessStage(run, stage, onExecution);
}

async function dispatchRolelessStage(
  run: { workspace: string; sessionId: string; runner: AgentToolRunner },
  stage: Exclude<StageSpec, RoleStageSpec>,
  onExecution?: (executionId: string) => void,
): Promise<Record<string, unknown>> {
  const unattended = await dispatchUnattended(run, stage, onExecution);
  return unattended ?? dispatchVerifyOnly(run, stage, onExecution);
}

async function dispatchVerifyOnly(
  run: { workspace: string; sessionId: string; runner: AgentToolRunner },
  stage: Exclude<StageSpec, RoleStageSpec>,
  onExecution?: (executionId: string) => void,
): Promise<Record<string, unknown>> {
  const { workspace, sessionId, runner } = run;
  const result = await runVerifyOnlyStage({
    workspace,
    sessionId,
    stage,
    verifyRunner: runner.verifyRunner,
    clients: runner.registry,
    ...(runner.interceptors === undefined ? {} : { interceptors: runner.interceptors }),
    onExecution,
  });
  const outcome = result.failure_reason === VERIFY_FAILED ? 'verify_failed' : 'complete';
  const finished = { stageId: stage.id, executionId: result.execution_id };
  log(stageFinishLine({ workspace, sessionId }, finished, { outcome, decision: '' }));
  return { ...result };
}

/**
 * Runs a stage of a declared unattended kind and logs its finish line.
 * Null when the stage is not unattended: it is a role stage, has a core `verify` list, or sets no trigger.
 */
async function dispatchUnattended(
  run: { workspace: string; sessionId: string; runner: AgentToolRunner },
  stage: StageSpec,
  onExecution?: (executionId: string) => void,
): Promise<Record<string, unknown> | null> {
  const { workspace, sessionId, runner } = run;
  const kind = isRoleStage(stage) || stage.verify.length > 0 ? null : unattendedKindOf(runner.pluginRegistry, stage);
  if (kind === null) return null;
  const result = await runUnattendedStage({
    workspace, sessionId, stage, kind, verifyRunner: runner.verifyRunner, lifecycle: runner.lifecycle,
    clients: runner.registry,
    ...(runner.interceptors === undefined ? {} : { interceptors: runner.interceptors }),
    onExecution,
  });
  const settled = result.outcome_status === 'complete' ? 'complete' : 'failed';
  const outcome = result.failure_reason === '' ? settled : result.failure_reason;
  const finished = { stageId: stage.id, executionId: result.execution_id };
  log(stageFinishLine({ workspace, sessionId }, finished, { outcome, decision: '' }));
  return { ...result };
}
