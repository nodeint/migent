import { log, type VerifyRunner } from '@nodeint/migent-kernel';
import { HANDOFF_FILE_PROTOCOL } from '@nodeint/migent-prompts';
import type { ExecutionContext, SessionStore } from '@nodeint/migent-session';

import type { LifecycleHost } from '../lifecycle-host.js';
import { stageExtensions } from '../response-extensions.js';
import { stageFacts } from '../run-setup.js';
import type { InterceptorChain } from '../runtime/interception.js';
import type { OperationRequest } from '../runtime/operation.js';
import { OperationRuntime } from '../runtime/operation-runtime.js';
import type { TraceSink } from '../runtime/trace.js';
import type { RunResult, RunTurnArgs, TurnDrive, TurnResult } from '../turn-types.js';
import { handoffPath, questionRequestPath } from '../turn-types.js';
import { ExecutionApplier } from './applier.js';
import {
  createAgentTurnOperation, createReplyGateOperation, createVerifyRunOperation, type GateServices,
} from './handlers.js';
import { createCommandsOperation, createLifecycleOperation, type NestedInvoker } from './lifecycle-handler.js';
import { toOutcomeData } from './outcome-data.js';
import { roleDefinition } from './role-definition.js';
import { lifecycleRequest, savedGateRequest, turnRequest } from './role-requests.js';
import { lifecycleOf, type RoleFacts, type RoleState } from './role-state.js';
import { buildRunResult } from './run-result.js';
import { toGateFailureData } from './types.js';

type Drive = TurnDrive;

function lifecycleFacts(drive: Drive, host: LifecycleHost | null): RoleFacts['lifecycle'] {
  const has = (point: 'execution.starting' | 'outcome.proposed'): boolean =>
    host !== null && host.bindings(point, drive.stage).length > 0;
  return {
    host, starting: has('execution.starting'), proposed: has('outcome.proposed'),
    turnLines: host?.turnLines() ?? {},
  };
}

function factsOf(drive: Drive, host: LifecycleHost | null): RoleFacts {
  const questionFile = questionRequestPath(drive.context);
  const handoffFile = handoffPath(drive.context);
  return {
    context: drive.context, clientId: drive.clientId, model: drive.model, profile: drive.profile,
    workspacePath: drive.workspacePath, sessionId: drive.sessionId, stage: drive.stage,
    decisionValues: drive.decisionValues, artifactName: drive.artifactName,
    ask: stageFacts(drive.stage).ask, protocol: drive.protocol,
    extensions: drive.sessionId === null
      ? { prompts: [], rules: [] } : stageExtensions(drive.context, drive.store.stageId(drive.context), drive.protocol),
    files: { protocol: drive.protocol, questionFile, handoffFile }, verifyCommands: drive.verifyCommands,
    maxVerify: drive.maxVerify, verifyTimeoutSec: drive.verifyTimeoutSec, lifecycle: lifecycleFacts(drive, host),
  };
}

function initialState(drive: Drive, facts: RoleFacts): RoleState {
  return {
    facts, turn: drive.turn, red: drive.red, verifyRuns: drive.verifyRuns, lastReport: drive.lastReport,
    lastResult: drive.lastResult, corrections: drive.corrections, classification: null, failureReason: '',
    failureDetail: '', currentAgentId: drive.currentAgentId, recordAgentId: drive.record.agentId,
    history: drive.record.history.map((item) => ({
      role: item.role === 'assistant' ? 'assistant' : 'user', content: item.content ?? '',
    })),
    status: drive.record.status, reply: null, pluginState: drive.pluginState ?? {}, firstTurn: null,
  };
}

/** Writes each runtime decision to the execution's debug log and stderr, as the turn steps always did. */
export function debugTrace(store: SessionStore, context: ExecutionContext): TraceSink {
  return {
    record: (entry) => {
      const line = `${new Date().toISOString()} runtime ${JSON.stringify(entry)}`;
      log(`debug: ${line}`);
      store.appendDebugLog(context, line);
    },
  };
}

/** The lifecycle operation, present only when the run has a lifecycle host. */
function lifecycleOperations(
  drive: Drive,
  live: {
    lifecycle: LifecycleHost | undefined; verifyRunner: VerifyRunner; applier: ExecutionApplier;
    nested: NestedInvoker;
  },
) {
  const { lifecycle, verifyRunner, applier } = live;
  if (lifecycle === undefined) return [];
  const { store, context, eventReporter } = drive;
  const services = {
    host: lifecycle, stage: drive.stage, store, context, eventReporter, verifyRunner, applier,
    workspace: drive.workspacePath, sessionId: drive.sessionId, clientId: drive.clientId,
    artifactName: drive.artifactName,
  };
  return [createLifecycleOperation(services, live.nested), createCommandsOperation(services)];
}

/**
 * The state and first request. `execution.starting` runs before the first turn until its chain has committed, so a
 * reopened execution whose chain was interrupted runs it again, and one past it does not.
 */
function firstStep(drive: Drive, facts: RoleFacts): { state: RoleState; request: OperationRequest } {
  const { pendingVerify } = drive;
  const first = {
    prompt: drive.currentPrompt, keepFile: drive.keepFile ?? false, newAgentId: drive.currentSession?.agentId ?? null,
  };
  const pending = lifecycleOf(facts).starting && drive.turn === 1 && drive.startingDone !== true;
  const starting = pendingVerify === null && pending;
  const state: RoleState = { ...initialState(drive, facts), firstTurn: starting ? first : null };
  if (starting) return { state, request: lifecycleRequest(state, 'execution.starting') };
  if (pendingVerify === null) return { state, request: turnRequest(state, first) };
  return {
    state,
    request: savedGateRequest(state, {
      responseText: pendingVerify.responseText, invokeError: pendingVerify.invokeError,
      gateFailure: toGateFailureData(pendingVerify.gateFailure),
      outcome: pendingVerify.outcome === null ? null : toOutcomeData(pendingVerify.outcome),
    }),
  };
}

/** Runs one role execution through the operation runtime and returns its result. */
export async function runRoleExecution(
  drive: Drive,
  services: {
    runTurn: (args: RunTurnArgs) => Promise<TurnResult>;
    verifyRunner: VerifyRunner;
    interceptors?: InterceptorChain;
    lifecycle?: LifecycleHost;
  },
): Promise<RunResult> {
  const { client, model, workspacePath, resolvedOptions, store, context, record, eventReporter } = drive;
  const facts = factsOf(drive, services.lifecycle ?? null);
  const applier = new ExecutionApplier({ record, store, context, eventReporter });
  const signalFile = drive.protocol >= HANDOFF_FILE_PROTOCOL ? facts.files.handoffFile : facts.files.questionFile;
  const gates: GateServices = {
    sessionId: drive.sessionId, stage: drive.stage, decisionValues: drive.decisionValues,
    artifactName: drive.artifactName, ask: facts.ask, protocol: drive.protocol,
    extensions: facts.extensions?.rules ?? [], files: facts.files, store, context,
  };
  const nested: NestedInvoker = { current: null };
  const scope = { sessionId: context.sessionId, stageId: store.stageId(context), role: drive.stage?.role ?? '' };
  const runtime = new OperationRuntime({
    applier,
    ...(services.interceptors === undefined ? {} : { interceptors: services.interceptors }),
    trace: debugTrace(store, context),
    operations: [
      createAgentTurnOperation({
        client, model, workspace: workspacePath, options: resolvedOptions, store, context, eventReporter,
        signalFile, applier, runTurn: services.runTurn, gates,
      }),
      createReplyGateOperation(gates),
      ...lifecycleOperations(drive, {
        lifecycle: services.lifecycle, verifyRunner: services.verifyRunner, applier, nested,
      }),
      createVerifyRunOperation({
        store, context, eventReporter, verifyRunner: services.verifyRunner, workspace: workspacePath, applier,
        cancel: 'role',
      }),
    ],
  });
  nested.current = (request) => runtime.invokeNested(scope, request);
  const { state, request } = firstStep(drive, facts);
  const end = await runtime.run({
    scope,
    definition: roleDefinition, state, request,
  });
  return buildRunResult({ record, store, context, eventReporter }, end);
}
