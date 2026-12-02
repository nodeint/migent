import type { Change } from './changes.js';
import type { QueuedTurn } from './role-prompts.js';
import { turnRequest } from './role-requests.js';
import type { RoleState, RoleTransition } from './role-state.js';

/**
 * Queues the next turn: the user message joins the history, and one progress write carries the turn kind, the
 * pending turn, and any plugin fields (progress and state) of the same commit.
 */
export function queueTurn(
  state: RoleState,
  queued: QueuedTurn,
  pre: {
    readonly changes: readonly Change[];
    readonly corrections: RoleState['corrections'];
    readonly fields?: Readonly<Record<string, unknown>>;
    readonly pluginState?: RoleState['pluginState'];
    readonly carry?: RoleState['carry'];
    /** Writes that follow the progress save, such as publication. */
    readonly after?: readonly Change[];
  },
): RoleTransition {
  const { corrections } = pre;
  const changes: Change[] = [
    ...pre.changes,
    { kind: 'appendHistory', role: 'user', content: queued.message },
    { kind: 'saveRecord' },
    {
      kind: 'saveProgress',
      fields: { ...pre.fields, turn_kind: queued.turnKind, pending_turn: state.turn + 1 },
    },
    ...pre.after ?? [],
  ];
  const next: RoleState = {
    ...state, turn: state.turn + 1, corrections, reply: null, currentAgentId: state.recordAgentId,
    pluginState: pre.pluginState ?? state.pluginState, carry: pre.carry ?? state.carry,
    history: [...state.history, { role: 'user', content: queued.message }],
  };
  return {
    kind: 'next', changes, state: next,
    request: turnRequest(next, { prompt: queued.prompt, keepFile: queued.keepFile, newAgentId: null }),
  };
}

// Marks the stage failed with the given error and saves the execution.
export function failStage(error: string, extra: Record<string, unknown>): Change[] {
  return [
    { kind: 'setStatus', status: 'failed' },
    { kind: 'saveRecord' },
    { kind: 'saveExecution', status: 'failed', error, extra },
  ];
}
