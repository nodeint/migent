import { describe, expect, test } from 'vitest';

import type { Change } from '../src/execution/changes.ts';
import { afterLifecycle } from '../src/execution/role-lifecycle.ts';
import type { RoleState } from '../src/execution/role-state.ts';
import type { LifecycleInput, LifecycleStep } from '../src/execution/types.ts';
import type { EventRecordBuilder } from '../src/lifecycle-host.ts';
import { eventProblem } from '../src/plugin-host/lifecycle-directive.ts';

/** Only the fields `afterLifecycle` reads; the rest of the state never matters to the commit order. */
const state = {
  facts: { context: { executionId: 'e1' }, verifyCommands: [], maxVerify: 0 },
  turn: 2, red: 0, verifyRuns: 0, lastReport: null, lastResult: null, pluginState: {}, carry: [],
  reply: { outcome: null }, firstTurn: { prompt: 'p', keepFile: false, newAgentId: null },
} as unknown as RoleState;

const proposed: LifecycleInput = { point: 'outcome.proposed', turn: 2, index: 0, pluginState: {} };

const everything: LifecycleStep = {
  plugin: 'demo', kind: 'directive', message: null, progressField: 'demo', invocationId: 'inv-1',
  directive: {
    directive: 'proceed',
    state: { n: 1 },
    progress: { p: 1 },
    carry: [{ label: 'Report', path: 'a.md' }],
    turn_files: [{ name: 'a.md', content: 'text' }, { name: 'b.md', content: 'more' }],
    events: [{ kind: 'demo.one', payload: {} }, { kind: 'demo.two', payload: {} }],
    publish: ['a.md', 'b.md'],
  },
};

/** The writes as the applier receives them, reduced to what orders them. */
function order(changes: readonly Change[]): string[] {
  return changes.map((change) => {
    switch (change.kind) {
      case 'saveTurnFile':
      case 'publishTurnFile':
        return `${change.kind}:${change.name}`;
      case 'emit':
        return `emit:${change.event}`;
      case 'saveExecution':
        return `saveExecution:${change.status}`;
      default:
        return change.kind;
    }
  });
}

describe('one directive commits in the design order', () => {
  test('outcome.proposed: turn files, events in list order, the execution save with its fields, then publish', () => {
    const transition = afterLifecycle(state, { input: proposed, step: everything, last: true }, []);
    expect(transition.kind).toBe('end');
    expect(order(transition.changes)).toEqual([
      'saveTurnFile:a.md', 'saveTurnFile:b.md', 'emit:demo.one', 'emit:demo.two',
      'setStatus', 'saveRecord', 'saveExecution:completed', 'publishTurnFile:a.md', 'publishTurnFile:b.md',
    ]);
    const save = transition.changes.find((change) => change.kind === 'saveExecution');
    expect(save).toMatchObject({
      extra: { demo: { p: 1 }, plugin_state: { demo: { n: 1 } }, carry: [{ label: 'Report', path: 'a.md' }] },
    });
  });

  test('a proceed before another handler saves its fields and publishes before the next one is requested', () => {
    const transition = afterLifecycle(state, { input: proposed, step: everything, last: false }, []);
    expect(transition.kind).toBe('next');
    expect(order(transition.changes)).toEqual([
      'saveTurnFile:a.md', 'saveTurnFile:b.md', 'emit:demo.one', 'emit:demo.two', 'saveProgress',
      'publishTurnFile:a.md', 'publishTurnFile:b.md',
    ]);
    if (transition.kind === 'next') {
      expect(transition.request.input).toMatchObject({ point: 'outcome.proposed', index: 1 });
    }
  });

  test('an event validated at one instant is written with that same timestamp', () => {
    const stamp = '2030-01-02T03:04:05.000Z';
    const step: LifecycleStep = {
      ...everything,
      directive: { ...everything.directive, events: [{ kind: 'demo.one', payload: {}, timestamp: stamp }] },
    };
    const transition = afterLifecycle(state, { input: proposed, step, last: true }, []);
    expect(transition.changes.find((change) => change.kind === 'emit')).toMatchObject({ timestamp: stamp });
  });

  test('a terminal fail commits the same writes before it fails the stage and publishes nothing', () => {
    const step: LifecycleStep = {
      ...everything, directive: { ...everything.directive, directive: 'fail', reason: null, message: 'no' },
    };
    const transition = afterLifecycle(state, { input: proposed, step, last: true }, []);
    expect(order(transition.changes)).toEqual([
      'saveTurnFile:a.md', 'saveTurnFile:b.md', 'emit:demo.one', 'emit:demo.two',
      'setStatus', 'saveRecord', 'saveExecution:failed',
    ]);
  });
});

describe('event validation sees the final logged record', () => {
  const schema = (properties: Record<string, unknown>) => ({
    events: [{ kind: 'demo.one', schema: { type: 'object', required: Object.keys(properties), properties }, traits: {} }],
  }) as unknown as Parameters<typeof eventProblem>[0];
  /** The log's envelope around the reporter draft: `v`, `seq` (`ahead` appends from 10), and `data`. */
  const record: EventRecordBuilder = (draft, ahead) => ({
    v: 2, seq: 10 + ahead, event: draft.event, timestamp: draft.timestamp, data: {},
  });
  const item = { kind: 'demo.one', payload: {} };
  const stamp = (timestamp: string, ahead = 0) => ({ timestamp, ahead, record });

  test('the schema sees the timestamp the record will be written with', () => {
    const entry = schema({ timestamp: { const: '2030-01-02T03:04:05.000Z' } });
    expect(eventProblem(entry, item, stamp('2030-01-02T03:04:05.000Z'))).toBeNull();
    expect(eventProblem(entry, item, stamp('2031-01-01T00:00:00.000Z'))).not.toBeNull();
  });

  test('the schema sees the log-owned envelope fields', () => {
    expect(eventProblem(schema({ v: { const: 2 }, data: { type: 'object' } }), item, stamp('t'))).toBeNull();
    expect(eventProblem(schema({ seq: { const: 12 } }), item, stamp('t', 2))).toBeNull();
    expect(eventProblem(schema({ seq: { const: 12 } }), item, stamp('t', 1))).not.toBeNull();
  });
});
