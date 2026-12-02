import type { Definition, Edge, OperationOutcome, OperationRequest, Transition } from '../runtime/operation.js';
import type { PlainData } from '../runtime/plain-data.js';
import type { Change } from './changes.js';
import { revive } from './plain.js';
import { afterChanges, beforeChanges } from './role-lifecycle.js';
import { LIFECYCLE_RUN, type LifecycleInput, type LifecycleOutput } from './types.js';

/** How an unattended execution ended. `reason` is empty for a success or a generic failure. */
export type UnattendedEnd = { readonly passed: boolean; readonly reason: string; readonly detail: string };

export type UnattendedState = {
  readonly turn: number;
  readonly pluginState: { readonly [plugin: string]: PlainData };
};

const UNATTENDED_EDGES: readonly Edge[] = [
  { from: LIFECYCLE_RUN, outcome: 'succeeded', to: { kind: 'next', operationId: LIFECYCLE_RUN } },
  { from: LIFECYCLE_RUN, outcome: 'succeeded', to: { kind: 'end' } },
];

type Directive = { readonly [key: string]: PlainData };

/** The request for the plugin at `index` of the `stage.unattended` chain. */
export function unattendedRequest(executionId: string, state: UnattendedState, index: number): OperationRequest {
  const input: LifecycleInput = { point: 'stage.unattended', turn: state.turn, index, pluginState: state.pluginState };
  return { identity: { executionId, operationId: LIFECYCLE_RUN, attempt: index + 1 }, input };
}

const asString = (value: PlainData | undefined): string => (typeof value === 'string' ? value : '');

/**
 * A stage with no role whose plugin runs on `stage.unattended`: no conversation, no client. Each accepted directive
 * commits before the next plugin runs; `proceed` after the last ends the execution as completed, `fail` or a
 * fail-closed step ends it as failed.
 */
export const unattendedDefinition = (executionId: string): Definition<UnattendedState, Change, UnattendedEnd> => ({
  edges: UNATTENDED_EDGES,
  decide(state, request, outcome) {
    if (outcome.kind !== 'succeeded') {
      throw new Error(`Operation ${request.identity.operationId} did not succeed: ${outcome.kind}`);
    }
    return decideStep({ executionId, state }, request, outcome);
  },
});

type Step = NonNullable<LifecycleOutput['step']>;

/** The progress and plugin-state fields a step's directive writes, and the plugin state after it. */
function directiveFields(
  state: UnattendedState,
  step: Step,
  directive: Directive,
): { fields: Record<string, unknown>; pluginState: Record<string, PlainData> } {
  const fields: Record<string, unknown> = {};
  if (directive.progress !== undefined && step.progressField !== null) fields[step.progressField] = directive.progress;
  const pluginState = { ...state.pluginState };
  if (directive.state !== undefined) {
    pluginState[step.plugin] = directive.state as PlainData;
    fields.plugin_state = pluginState;
  }
  return { fields, pluginState };
}

/** A failed step or a `fail` directive: a null or absent reason is a generic failure with no reason recorded. */
function stepFailure(
  step: Step,
  directive: Directive,
  fields: Record<string, unknown>,
): { reason: string; message: string; extra: Record<string, unknown> } {
  const generic = step.kind === 'failed' || directive.reason === null;
  const reason = generic ? '' : asString(directive.reason);
  const message = step.kind === 'failed' ? step.message ?? '' : asString(directive.message);
  const extra: Record<string, unknown> = { ...fields };
  if (reason !== '') extra.failure_reason = reason;
  if (typeof directive.resume_prompt === 'string') extra.resume_prompt = directive.resume_prompt;
  return { reason, message, extra };
}

function decideStep(
  scope: { executionId: string; state: UnattendedState },
  request: OperationRequest,
  outcome: Extract<OperationOutcome<PlainData, Change>, { kind: 'succeeded' }>,
): Transition<UnattendedState, Change, UnattendedEnd> {
  const { executionId, state } = scope;
  const input = request.input as LifecycleInput;
  const { step, last } = revive<LifecycleOutput>(outcome.output);
  const handled = outcome.changes;
  if (step === null && input.index === 0) {
    return failedEnd([...handled], { reason: '', message: 'No plugin is registered to run this unattended stage.' });
  }
  if (step === null) return completed([...handled], {});
  const directive: Directive = step.directive ?? {};
  const { fields, pluginState } = directiveFields(state, step, directive);
  const before = beforeChanges(state.turn, directive);
  const after = afterChanges(state.turn, directive);
  if (step.kind === 'failed' || directive.directive === 'fail') {
    return failedEnd([...handled, ...before], stepFailure(step, directive, fields), after);
  }
  const next = { ...state, pluginState };
  if (last) return completed([...handled, ...before], fields, after);
  const changes: Change[] = [...handled, ...before];
  if (Object.keys(fields).length > 0) changes.push({ kind: 'saveProgress', fields });
  changes.push(...after);
  return { kind: 'next', changes, state: next, request: unattendedRequest(executionId, next, input.index + 1) };
}

function failedEnd(
  before: Change[],
  failure: { reason: string; message: string; extra?: Record<string, unknown> },
  after: readonly Change[] = [],
): Transition<UnattendedState, Change, UnattendedEnd> {
  return {
    kind: 'end', result: { passed: false, reason: failure.reason, detail: failure.message },
    changes: [
      ...before,
      { kind: 'setStatus', status: 'failed' },
      { kind: 'saveExecution', status: 'failed', error: failure.message, extra: failure.extra ?? {} },
      ...after,
    ],
  };
}

function completed(
  before: Change[],
  fields: Record<string, unknown>,
  after: readonly Change[] = [],
): Transition<UnattendedState, Change, UnattendedEnd> {
  return {
    kind: 'end', result: { passed: true, reason: '', detail: '' },
    changes: [
      ...before,
      { kind: 'setStatus', status: 'completed' },
      {
        kind: 'saveExecution', status: 'completed', extra: fields,
        outcome: { status: 'complete', blocker: null, decision: null, question: null, questions: [], extensions: {} },
      },
      ...after,
    ],
  };
}
