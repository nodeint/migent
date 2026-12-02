import type { PlainData } from '../runtime/plain-data.js';
import { finalFields, verifyFields } from '../turn-steps.js';
import type { Change } from './changes.js';
import { directedTurn } from './role-prompts.js';
import { failStage, queueTurn } from './role-queue.js';
import { lifecycleRequest, turnRequest } from './role-requests.js';
import { endExecution, type RoleState, type RoleTransition, verifyFactsOf } from './role-state.js';
import type { LifecycleInput, LifecycleStep } from './types.js';

type Directive = { readonly [key: string]: PlainData };
type Carried = NonNullable<RoleState['carry']>;

/** What one directive wrote, by commit stage, in the design's order. */
type Commit = {
  /** `turn_files`, then `events`, in list order. */
  readonly before: Change[];
  /** `progress`, `state`, and `carry`: fields of the execution save. */
  readonly fields: Record<string, unknown>;
  /** `publish`, after the execution save. */
  readonly after: Change[];
  readonly pluginState: Record<string, unknown>;
  readonly carry: Carried;
};

const list = (value: PlainData | undefined): readonly { readonly [key: string]: PlainData }[] =>
  Array.isArray(value) ? value as unknown as readonly { readonly [key: string]: PlainData }[] : [];

/** Turn files, then events in list order: the writes before the execution save. */
export function beforeChanges(turn: number, directive: Directive): Change[] {
  const files = list(directive.turn_files).map((file): Change => ({
    kind: 'saveTurnFile', turn, name: String(file.name), text: String(file.content),
  }));
  const events = list(directive.events).map((event): Change => ({
    kind: 'emit', event: String(event.kind), summary: typeof event.summary === 'string' ? event.summary : null,
    details: event.payload as unknown as Record<string, unknown>,
    ...(typeof event.timestamp === 'string' ? { timestamp: event.timestamp } : {}),
  }));
  return [...files, ...events];
}

/** `publish`: the copies after the execution save, for a `proceed` directive only. */
export function afterChanges(turn: number, directive: Directive): Change[] {
  const names = directive.directive === 'proceed' && Array.isArray(directive.publish) ? directive.publish : [];
  return names.map((name): Change => ({ kind: 'publishTurnFile', turn, name: String(name) }));
}

/** What one accepted directive commits. Plugin state and carry accumulate over the chain. */
function commitOf(state: RoleState, step: LifecycleStep): Commit {
  const directive = step.directive ?? {};
  const fields: Record<string, unknown> = {};
  if (directive.progress !== undefined && step.progressField !== null) {
    fields[step.progressField] = directive.progress;
  }
  const added = list(directive.carry).map((item) => ({ label: String(item.label), path: String(item.path) }));
  const carry: Carried = [...state.carry ?? [], ...added];
  if (added.length > 0) fields.carry = carry;
  const pluginState: Record<string, unknown> = { ...state.pluginState ?? {} };
  if (directive.state !== undefined) {
    pluginState[step.plugin] = directive.state;
    fields.plugin_state = pluginState;
  }
  return {
    before: beforeChanges(state.turn, directive), fields, after: afterChanges(state.turn, directive),
    pluginState, carry,
  };
}

const asString = (value: PlainData | undefined): string => (typeof value === 'string' ? value : '');

/** The execution fields every ending of a chain keeps: its commit and the verify counters. */
function endFields(state: RoleState, commit: Commit): Record<string, unknown> {
  return finalFields(state.turn, { ...verifyFields(verifyFactsOf(state), null) ?? {}, ...commit.fields });
}

/** A fail-closed or `fail` step ends the execution as a failed stage. A null reason is a generic failure. */
function failed(
  state: RoleState,
  step: LifecycleStep,
  context: { commit: Commit; handled: readonly Change[]; point: LifecycleInput['point'] },
): RoleTransition {
  const { commit, handled, point } = context;
  const directive = step.directive ?? {};
  const reason = step.kind === 'failed' || directive.reason === null ? '' : asString(directive.reason);
  const message = step.kind === 'failed' ? step.message ?? '' : asString(directive.message);
  const base = point === 'execution.starting' ? commit.fields : endFields(state, commit);
  const fields: Record<string, unknown> = { ...base };
  if (reason !== '') fields.failure_reason = reason;
  if (typeof directive.resume_prompt === 'string') fields.resume_prompt = directive.resume_prompt;
  const changes: Change[] = [...handled, ...commit.before, ...failStage(message, fields), ...commit.after];
  return endExecution(
    { ...state, status: 'failed', failureReason: reason, failureDetail: message, pluginState: commit.pluginState },
    null,
    changes,
  );
}

/** The accepted directive's writes, then the next plugin of the same chain. */
function advance(
  state: RoleState,
  step: { readonly commit: Commit; readonly input: LifecycleInput; readonly handled: readonly Change[] },
): RoleTransition {
  const { commit, input, handled } = step;
  const next: RoleState = { ...state, pluginState: commit.pluginState, carry: commit.carry };
  const changes: Change[] = [...handled, ...commit.before];
  if (Object.keys(commit.fields).length > 0) changes.push({ kind: 'saveProgress', fields: commit.fields });
  changes.push(...commit.after);
  return { kind: 'next', changes, state: next, request: lifecycleRequest(next, input.point, input.index + 1) };
}

/** The first turn goes ahead once the last `execution.starting` directive has committed. */
function startFirstTurn(state: RoleState, commit: Commit, handled: readonly Change[]): RoleTransition {
  const first = state.firstTurn ?? null;
  if (first === null) throw new Error('execution.starting ran without a pending first turn.');
  const next: RoleState = { ...state, firstTurn: null, pluginState: commit.pluginState, carry: commit.carry };
  const fields = { ...commit.fields, lifecycle_starting: 'done' };
  const changes: Change[] = [...handled, ...commit.before, { kind: 'saveProgress', fields }, ...commit.after];
  return { kind: 'next', changes, state: next, request: turnRequest(next, first) };
}

/** Completes the stage once the last `outcome.proposed` directive has committed. */
function complete(state: RoleState, commit: Commit, handled: readonly Change[]): RoleTransition {
  const outcome = state.reply?.outcome ?? null;
  const verified = state.facts.verifyCommands.length > 0 && state.lastResult === 'pass';
  const changes: Change[] = [
    ...handled, ...commit.before,
    { kind: 'setStatus', status: 'completed' },
    { kind: 'saveRecord' },
    { kind: 'saveExecution', status: 'completed', outcome, extra: endFields(state, commit) },
  ];
  if (verified) changes.push({ kind: 'publishVerifyReport', turn: state.turn });
  changes.push(...commit.after);
  return endExecution(
    { ...state, status: 'completed', pluginState: commit.pluginState, carry: commit.carry }, outcome, changes,
  );
}

const NO_STEP: LifecycleStep = {
  plugin: '', kind: 'directive', directive: {}, message: null, progressField: null, invocationId: null,
};

/** Decides what follows one plugin's invocation. Each accepted directive is committed before the next runs. */
export function afterLifecycle(
  state: RoleState,
  chain: { readonly input: LifecycleInput; readonly step: LifecycleStep | null; readonly last: boolean },
  handled: readonly Change[],
): RoleTransition {
  const { input, step, last } = chain;
  const starting = input.point === 'execution.starting';
  const commit = commitOf(state, step ?? NO_STEP);
  if (step === null) return starting ? startFirstTurn(state, commit, handled) : complete(state, commit, handled);
  if (step.kind === 'failed' || step.directive?.directive === 'fail') {
    return failed(state, step, { commit, handled, point: input.point });
  }
  const directive: Directive = step.directive ?? {};
  if (directive.directive === 'continue') {
    const queued = directedTurn(state, { prompt: asString(directive.prompt), turnKind: asString(directive.turn_kind) });
    return queueTurn(state, queued, {
      changes: [...handled, ...commit.before], corrections: state.corrections, fields: commit.fields,
      pluginState: commit.pluginState, carry: commit.carry, after: commit.after,
    });
  }
  if (!last) return advance(state, { commit, input, handled });
  return starting ? startFirstTurn(state, commit, handled) : complete(state, commit, handled);
}
