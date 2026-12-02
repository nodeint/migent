import type { PluginRegistry } from '@nodeint/migent-contracts';
import type { ClientRegistry, VerifyRunner } from '@nodeint/migent-kernel';
import { formatClock, log } from '@nodeint/migent-kernel';
import { AgentSessionRecord, type ExecutionContext, parseExecutionId,SessionStore } from '@nodeint/migent-session';
import type { StageSpec } from '@nodeint/migent-workflow';

import type { RunResult } from './agent-runner.js';
import { ExecutionApplier } from './execution/applier.js';
import { createCommandsOperation, createLifecycleOperation, type NestedInvoker } from './execution/lifecycle-handler.js';
import { debugTrace } from './execution/run-role.js';
import { unattendedDefinition, unattendedRequest } from './execution/unattended-definition.js';
import type { LifecycleHost } from './lifecycle-host.js';
import { ProviderEventReporter } from './provider-events.js';
import type { InterceptorChain } from './runtime/interception.js';
import { OperationRuntime } from './runtime/operation-runtime.js';
import { executionJson } from './verify-only.js';

/**
 * The declared execution kind of an unattended stage: the entry whose `unattended.trigger` is set on the stage.
 * Null when the stage is not unattended.
 */
export function unattendedKindOf(registry: PluginRegistry, stage: StageSpec): string | null {
  for (const id of registry.ids()) {
    const declared = registry.get(id)?.manifest.extensions?.unattended;
    if (declared === undefined) continue;
    const value = stage.extensions?.[id]?.[declared.trigger];
    if (value !== undefined && value !== null) return declared.execution_kind;
  }
  return null;
}

/** Runs one unattended execution: no conversation, no client; the `stage.unattended` chain decides the end. */
export async function runUnattendedStage(input: {
  workspace: string;
  sessionId: string;
  stage: StageSpec;
  kind: string;
  verifyRunner: VerifyRunner;
  lifecycle: LifecycleHost | undefined;
  clients?: ClientRegistry;
  interceptors?: InterceptorChain;
  /** Reuse a cancelled execution that has already been reopened. */
  executionId?: string | null;
  onExecution?: (executionId: string) => void;
}): Promise<RunResult> {
  const { workspace, sessionId, stage, kind } = input;
  const store = new SessionStore(workspace);
  const context = openContext(store, input);
  input.onExecution?.(context.executionId);
  if (input.executionId === null || input.executionId === undefined) {
    const attempt = parseExecutionId(context.executionId)?.attempt ?? null;
    log([`stage ${stage.id}`, ...attempt === null ? [] : [`attempt ${attempt}`], formatClock(), kind].join(' · ') + '.');
  }
  const eventReporter = new ProviderEventReporter({ store, context }, { client: '', model: '' });
  const record = new AgentSessionRecord({ client: '', model: '', workspace, status: 'running' });
  const applier = new ExecutionApplier({ record, store, context, eventReporter });
  const nested: NestedInvoker = { current: null };
  const scope = { sessionId: context.sessionId, stageId: stage.id, role: '' };
  const { lifecycle } = input;
  const services = lifecycle === undefined ? null : {
    host: lifecycle, stage, store, context, eventReporter, verifyRunner: input.verifyRunner, applier, workspace,
    sessionId, clientId: '', artifactName: null,
  };
  const runtime = new OperationRuntime({
    applier,
    ...(input.interceptors === undefined ? {} : { interceptors: input.interceptors }),
    trace: debugTrace(store, context),
    operations: services === null
      ? []
      : [createLifecycleOperation(services, nested), createCommandsOperation(services)],
  });
  nested.current = (request) => runtime.invokeNested(scope, request);
  const state = { turn: 1, pluginState: {} };
  const end = await runtime.run({
    scope, definition: unattendedDefinition(context.executionId), state,
    request: unattendedRequest(context.executionId, state, 0),
  });
  return executionJson(store, context, end.passed
    ? { outcomeStatus: 'complete', failureReason: '' }
    : { outcomeStatus: '', failureReason: end.reason, failureDetail: end.detail });
}

function openContext(
  store: SessionStore,
  input: { sessionId: string; stage: { id: string }; kind: string; executionId?: string | null },
): ExecutionContext {
  const { sessionId, executionId = null } = input;
  if (executionId === null) return store.openUnattendedExecution(sessionId, input.stage.id, input.kind);
  const context = store.executionContext(sessionId, executionId);
  if (context === null) throw new Error(`Execution ${executionId} was not found in session ${sessionId}.`);
  store.clearVerifyTurn(context);
  return context;
}
