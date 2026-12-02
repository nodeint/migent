import { existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

import type { CommandsRunResult } from '@nodeint/migent-contracts';
import { cancellationSignal, utcNow, type VerifyRunner } from '@nodeint/migent-kernel';
import { type ExecutionContext, previewRecordedEvent, type SessionStore } from '@nodeint/migent-session';
import type { StageSpec } from '@nodeint/migent-workflow';

import type { EventRecordBuilder, LifecycleHost } from '../lifecycle-host.js';
import { ProviderEvent, type ProviderEventReporter } from '../provider-events.js';
import type { ChangeApplier, Operation, OperationRequest } from '../runtime/operation.js';
import type { PlainData } from '../runtime/plain-data.js';
import { sessionPaths } from '../turn-types.js';
import { commitCancelled } from './cancel.js';
import type { Change } from './changes.js';
import { detach, revive } from './plain.js';
import { commandsInputCheck, commandsOutputCheck, lifecycleInputCheck, lifecycleOutputCheck } from './shapes.js';
import {
  COMMANDS_RUN, type CommandsInput, type CommandsOutput, LIFECYCLE_RUN, type LifecycleInput,
  type LifecycleOutput, type LifecycleStep,
} from './types.js';

/** Live services of a lifecycle chain. They reach the handler through its construction, never the request. */
export type LifecycleServices = {
  readonly host: LifecycleHost;
  readonly stage: StageSpec | null;
  readonly store: SessionStore;
  readonly context: ExecutionContext;
  readonly eventReporter: ProviderEventReporter;
  readonly verifyRunner: Pick<VerifyRunner, 'run'>;
  readonly workspace: string;
  readonly applier: ChangeApplier<Change>;
  readonly sessionId: string | null;
  readonly clientId: string;
  readonly artifactName: string | null;
};

/** Starts a nested operation through the runtime that runs this chain. It exists once the runtime is built. */
export type NestedInvoker = { current: ((request: OperationRequest) => Promise<PlainData>) | null };

type CommandsServices = Pick<
  LifecycleServices,
  'host' | 'store' | 'context' | 'eventReporter' | 'verifyRunner' | 'workspace' | 'applier' | 'clientId'
>;

/** A directory of its own for each command run of a turn, so no run overwrites the logs of an earlier one. */
function runDirectory(services: CommandsServices, turn: number): string {
  const base = path.join(services.store.turnDirectory(services.context, turn), 'lifecycle');
  const taken = existsSync(base) ? readdirSync(base).length : 0;
  return path.join(base, String(taken + 1).padStart(RUN_PAD_WIDTH, '0'));
}

const RUN_PAD_WIDTH = 2;

/** The record the log would append for an event of this execution: the reporter's draft, then the log's envelope. */
function recordBuilder(
  services: Pick<LifecycleServices, 'context' | 'clientId'>,
  stageId: string,
): EventRecordBuilder {
  const { context, clientId } = services;
  const sessionDirectory = path.dirname(path.dirname(context.directory));
  return (draft, ahead) => previewRecordedEvent(sessionDirectory, new ProviderEvent({
    event: draft.event, client: clientId, sessionId: context.sessionId, executionId: context.executionId, stageId,
    timestamp: draft.timestamp, summary: draft.summary, details: { ...draft.details },
  }).toJson(), ahead);
}

/** Whether the path is a regular file; a directory of the same name cannot be published. */
function isFile(target: string): boolean {
  try {
    return statSync(target).isFile();
  } catch {
    return false;
  }
}

/**
 * `commands.run`: the generic operation over the existing runner. It clears the stale endpoint, records the
 * declared started event before launching, emits the declared heartbeat, and returns the raw results. It has no
 * interceptable field.
 */
export function createCommandsOperation(services: CommandsServices): Operation<CommandsInput, CommandsOutput, Change> {
  return {
    id: COMMANDS_RUN,
    acceptsInput: (input): input is CommandsInput => commandsInputCheck(input),
    producesOutput: (output): output is CommandsOutput => commandsOutputCheck(output),
    handle: async (input) => ({ kind: 'succeeded', output: await runCommands(services, input), changes: [] }),
  };
}

async function runCommands(services: CommandsServices, request: CommandsInput): Promise<CommandsOutput> {
  const { store, context, eventReporter } = services;
  const { turn } = request;
  const record = recordBuilder(services, store.stageId(context));
  store.clearProcessEndpoint(context);
  // The record is validated and written with one timestamp, before the commands launch.
  const startedAt = utcNow();
  const startedProblem = services.host.eventProblem(
    request.plugin, request.started_event, { timestamp: startedAt, ahead: 0, record },
  );
  if (startedProblem !== null) throw new Error(startedProblem);
  eventReporter.emitAt({
    event: request.started_event.kind, summary: request.started_event.summary ?? null,
    details: { ...request.started_event.payload }, timestamp: startedAt,
  });
  try {
    const result = await services.verifyRunner.run({
      commands: [...request.commands],
      workspace: services.workspace,
      executionDirectory: context.directory,
      turnDirectory: runDirectory(services, turn),
      timeoutSec: request.timeout_sec,
      onStart: (info) => { store.saveProcessMetadata(context, info); },
      onEnd: () => { store.clearProcessEndpoint(context); },
      onHeartbeat: (command, elapsed) => {
        const payload = { turn, command, elapsed_seconds: elapsed };
        // The record that reaches the log must match the declared schema; a mismatch stops the command.
        const summary = `${command} running for ${elapsed}s`;
        const timestamp = utcNow();
        const problem = services.host.eventProblem(
          request.plugin, { kind: request.heartbeat_event.kind, payload, summary }, { timestamp, ahead: 0, record },
        );
        if (problem !== null) throw new Error(problem);
        eventReporter.emitAt({ event: request.heartbeat_event.kind, summary, details: payload, timestamp });
      },
    });
    return {
      infra_error: result.infraError,
      commands: result.commands.map((item) => ({
        command: item.command, status: item.status, exit_code: item.exitCode, log: item.log, tail: [...item.tail],
      })),
    };
  } catch (error) {
    return commitCancelled({ applier: services.applier, context, style: 'role' }, error);
  }
}

/** An unattended execution has no conversation to record, so it cancels as a verify-only execution does. */
function cancelStyle(input: LifecycleInput): 'role' | 'verify-only' {
  return input.point === 'stage.unattended' ? 'verify-only' : 'role';
}

function stepOf(plugin: string, host: LifecycleHost, result: Awaited<ReturnType<LifecycleHost['invoke']>>): LifecycleStep {
  const progressField = host.progressField(plugin);
  if (result.kind === 'directive') {
    return {
      plugin, kind: 'directive', directive: revive<NonNullable<LifecycleStep['directive']>>(detach(result.directive)),
      message: null, progressField, invocationId: result.invocationId,
    };
  }
  return {
    plugin, kind: 'failed', directive: null, message: result.kind === 'failed' ? result.message : null, progressField,
    invocationId: null,
  };
}

/** One plugin of the chain: the one at `input.index`. The definition commits its directive before the next runs. */
async function runStep(
  services: LifecycleServices,
  nested: NestedInvoker,
  input: LifecycleInput,
): Promise<LifecycleOutput> {
  const { host, stage, context, store } = services;
  const stageId = store.stageId(context);
  const bindings = host.bindings(input.point, stage);
  const binding = bindings[input.index];
  if (binding === undefined) return { step: null, last: true };
  const paths = sessionPaths(context, services.sessionId);
  const invoke = nested.current;
  if (invoke === null) throw new Error('The lifecycle operation ran before its runtime was ready.');
  const result = await host.invoke(binding, {
    point: input.point,
    stage,
    input: {
      stage: stageId,
      form: input.point === 'stage.unattended' ? 'unattended' : 'role',
      turn: input.turn,
      state: input.pluginState[binding.plugin] ?? null,
      stageArtifactPath: services.artifactName === null
        ? null : path.join(context.artifactDirectory, services.artifactName),
      taskPath: paths.taskFile ?? '',
      sessionDir: paths.sessionDirectory ?? '',
    },
    commands: async (request) => revive<CommandsRunResult>(await invoke({
      identity: { executionId: context.executionId, operationId: COMMANDS_RUN, attempt: input.turn },
      input: detach({ plugin: binding.plugin, turn: input.turn, ...request }),
    })),
    turnFileExists: (name) => isFile(path.join(store.turnDirectory(context, input.turn), name)),
    record: recordBuilder(services, stageId),
  });
  if (result.kind === 'cancelled') {
    // Cancelled outside commands.run: nothing was committed yet. Commit the cancelled writes and rethrow.
    try {
      cancellationSignal().throwIfCancelled();
    } catch (error) {
      return commitCancelled({ applier: services.applier, context, style: cancelStyle(input) }, error);
    }
    throw new Error('The lifecycle handler was cancelled without a cancellation request.');
  }
  return { step: stepOf(binding.plugin, host, result), last: input.index + 1 >= bindings.length };
}

/** One plugin's lifecycle invocation for a point. The host owns invocation, validation, and the fail-closed rules. */
export function createLifecycleOperation(
  services: LifecycleServices,
  nested: NestedInvoker,
): Operation<LifecycleInput, LifecycleOutput, Change> {
  return {
    id: LIFECYCLE_RUN,
    acceptsInput: (input): input is LifecycleInput => lifecycleInputCheck(input),
    producesOutput: (output): output is LifecycleOutput => lifecycleOutputCheck(output),
    handle: async (input) => ({ kind: 'succeeded', output: await runStep(services, nested, input), changes: [] }),
    settle: (input, output) => settleStep(services, input, output),
  };
}

/** Checks the directive's events at the log position they will get, now that interceptors have written theirs. */
function settleStep(services: LifecycleServices, input: LifecycleInput, output: LifecycleOutput): LifecycleOutput {
  const { step } = output;
  if (step?.kind !== 'directive' || step.directive === null) return output;
  const { host, context, store } = services;
  const stageId = store.stageId(context);
  const message = host.settle(
    step.plugin,
    { point: input.point, stage: stageId, events: step.directive.events, invocationId: step.invocationId ?? '' },
    recordBuilder(services, stageId),
  );
  if (message === null) return output;
  return { step: { ...step, kind: 'failed', directive: null, message }, last: true };
}
