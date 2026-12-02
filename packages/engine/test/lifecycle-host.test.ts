import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import type {
  ExtensionCatalog, LifecycleDirective, LifecycleHandler, LifecyclePoint, Plugin, PluginRegistry, TSchema,
} from '@nodeint/migent-contracts';
import { raiseCancellation, resetCancellation } from '@nodeint/migent-kernel';
import { readParsedEvents } from '@nodeint/migent-session';
import { describe, expect, test } from 'vitest';

import { AgentToolRunner, executeNamedWorkflow } from '../src/index.ts';
import { registryOf, ScriptedClient, tempDir } from './support.ts';

const open = { type: 'object' } as unknown as TSchema;
const stageSchema = {
  type: 'object', properties: { probe: { type: ['string', 'null'] }, early: { type: ['string', 'null'] } },
} as unknown as Extract<ExtensionCatalog[number]['fields']['stage'], object>;

const lateSchema = {
  type: 'object', properties: { late: { type: ['string', 'null'] }, lateStart: { type: ['string', 'null'] } },
} as unknown as Extract<ExtensionCatalog[number]['fields']['stage'], object>;

const catalog: ExtensionCatalog = [{
  plugin: 'demo',
  version: 1,
  fields: { stage: stageSchema },
  triggers: { 'execution.starting': 'early', 'outcome.proposed': 'probe' },
  events: [{ kind: 'demo.ran', schema: open, traits: { folds: true } }],
  reasons: { demo_held: 'held_conversation' },
  files: { names: ['demo.md'] },
  progress_field: 'demo',
  turn_kinds: { nudge: { plain: 'Nudge the plain way.', handoff: 'Nudge the handoff way.' } },
}, {
  plugin: 'second',
  version: 1,
  fields: { stage: lateSchema },
  triggers: { 'execution.starting': 'lateStart', 'outcome.proposed': 'late' },
  events: [{ kind: 'second.ran', schema: open, traits: { folds: true } }],
  files: { names: ['demo.md'] },
}];

const BASE_CONFIG = 'agents:\n  fake:\n    client: { type: fake }\n    model: m1\nroles:\n  developer:\n    agent: fake\n';
/** Only registered plugins are enabled; a plugin-less run still enables `demo` to prove a missing registration. */
const configOf = (ids: readonly string[]): string => {
  const enabled = (ids.length === 0 ? ['demo'] : ids).map((id) => `  ${id}:\n    enabled: true\n`).join('');
  return `${BASE_CONFIG}plugins:\n${enabled}`;
};
const probed = 'schema_version: 8\nid: wf\nstages:\n  - id: one\n    role: developer\n    probe: go\n';
const both = `${probed}    early: go\n`;
const plain = 'schema_version: 8\nid: wf\nstages:\n  - id: one\n    role: developer\n';
const COMPLETE = 'status: complete\n\ndone';

type Handlers = Partial<Record<LifecyclePoint, LifecycleHandler>>;

const demo = (handlers: Handlers, manifest: Partial<Plugin['manifest']['uses']> = {}, id = 'demo'): Plugin => ({
  manifest: {
    id, version: '1.0.0', apiVersion: { major: 1, minor: 5 }, advisory: false,
    configSchema: open,
    uses: {
      operations: [], events: [], session: [], artifacts: [], agents: false, config: [],
      lifecycle: ['execution.starting', 'outcome.proposed'], commands: true, ...manifest,
    },
    extensions: catalog.find((entry) => entry.plugin === id),
  },
  activate: (_options, migent) => {
    for (const [point, handler] of Object.entries(handlers)) migent.lifecycle.on(point as LifecyclePoint, handler);
  },
});

async function run(
  workflow: string,
  plugins: Plugin | readonly Plugin[] | null,
  replies = [COMPLETE],
  scripted = new ScriptedClient(replies),
) {
  const list = plugins === null ? [] : [plugins].flat();
  const workspace = tempDir('migent-lifecycle-');
  mkdirSync(path.join(workspace, '.migent', 'workflows'), { recursive: true });
  writeFileSync(path.join(workspace, '.migent', 'config.yaml'), configOf(list.map((entry) => entry.manifest.id)), 'utf8');
  writeFileSync(path.join(workspace, '.migent', 'workflows', 'wf.yaml'), workflow, 'utf8');
  const client = scripted;
  const runner = new AgentToolRunner(registryOf({ fake: client }), 10);
  runner.pluginRegistry = {
    ids: () => list.map((entry) => entry.manifest.id),
    get: (id) => list.find((entry) => entry.manifest.id === id),
  } satisfies PluginRegistry;
  const result = await executeNamedWorkflow(
    workspace, { workflowId: 'wf', task: 'go', extensions: catalog }, runner,
  );
  const session = path.join(workspace, '.migent', 'sessions', result.sessionId);
  const events = readParsedEvents(path.join(session, 'events.jsonl'));
  const execution = JSON.parse(readFileSync(
    path.join(session, 'executions', '0001-one--attempt-01', 'execution.json'), 'utf8',
  )) as Record<string, unknown>;
  return { result, events, execution, client, session };
}

const proceed: LifecycleDirective = { directive: 'proceed' };

describe('trigger gating', () => {
  test('a stage without the trigger key never reaches the plugin', async () => {
    const seen: string[] = [];
    const handler: LifecycleHandler = async (input) => { seen.push(input.stage); return proceed; };
    const { result } = await run(plain, demo({ 'execution.starting': handler, 'outcome.proposed': handler }));
    expect(seen).toEqual([]);
    expect(result).toMatchObject({ code: 0, stopReason: 'completed' });
  });

  test('a null trigger key counts as unset', async () => {
    const seen: string[] = [];
    const handler: LifecycleHandler = async (input) => { seen.push(input.stage); return proceed; };
    await run(`${plain}    probe: null\n`, demo({ 'execution.starting': handler, 'outcome.proposed': handler }));
    expect(seen).toEqual([]);
  });

  test('execution.starting runs before the first turn and outcome.proposed after the complete handoff', async () => {
    const order: string[] = [];
    const client = { turns: 0 };
    const { result, events } = await run(both, demo({
      'execution.starting': async (input) => { order.push(`starting@${input.turn}`); client.turns += 1; return proceed; },
      'outcome.proposed': async (input) => { order.push(`proposed@${input.turn}`); return proceed; },
    }));
    expect(order).toEqual(['starting@1', 'proposed@1']);
    expect(result.status).toBe('completed');
    expect(events.filter((event) => event.event === 'plugin.decision')).toHaveLength(2);
  });
});

describe('directives', () => {
  test('continue queues a declared turn kind in the same conversation, and state survives the reply', async () => {
    const states: unknown[] = [];
    const { result, execution, client } = await run(probed, demo({
      'outcome.proposed': async (input) => {
        states.push(input.state);
        if (input.turn === 1) {
          return { directive: 'continue', prompt: 'Again, please.', turn_kind: 'nudge', state: { seen: input.turn } };
        }
        return { ...proceed, progress: { done: true } };
      },
    }), [COMPLETE, COMPLETE]);
    expect(states).toEqual([null, { seen: 1 }]);
    expect(result.status).toBe('completed');
    expect(execution.turn_kind).toBe('nudge');
    expect(execution.demo).toEqual({ done: true });
    expect(execution.plugin_state).toEqual({ demo: { seen: 1 } });
    expect(client.calls).toHaveLength(2);
    expect(client.calls[1]?.prompt).toContain('Again, please.');
    expect(client.calls[1]?.prompt).toContain('Nudge the handoff way.');
  });

  test('an undeclared turn kind fails the execution with a null reason and no hold', async () => {
    const { execution, events } = await run(probed, demo({
      'outcome.proposed': async () => ({ directive: 'continue', prompt: 'x', turn_kind: 'unknown' }),
    }));
    expect(execution.status).toBe('failed');
    expect(execution.failure_reason).toBeUndefined();
    expect(execution.error).toBe('plugin demo cannot run outcome.proposed for stage one');
    const failed = events.filter((event) => event.event === 'plugin.failed');
    expect(failed).toHaveLength(1);
    expect(failed[0]?.data.on_error).toBe('ignore');
  });

  test('fail with a declared reason records it, keeps its resume prompt, and writes its turn file and event', async () => {
    const { execution, events, session } = await run(probed, demo({
      'outcome.proposed': async () => ({
        directive: 'fail', reason: 'demo_held', message: 'held it', resume_prompt: 'again',
        turn_files: [{ name: 'demo.md', content: 'report' }],
        events: [{ kind: 'demo.ran', payload: { n: 1 } }],
      }),
    }));
    expect(execution.failure_reason).toBe('demo_held');
    expect(execution.resume_prompt).toBe('again');
    expect(readFileSync(path.join(session, 'executions', '0001-one--attempt-01', 'turns', '01', 'demo.md'), 'utf8'))
      .toBe('report');
    expect(events.some((event) => event.event === 'demo.ran')).toBe(true);
  });
});

describe('fail-closed host rules', () => {
  const failures = async (plugin: Plugin | null) => {
    const { execution, events } = await run(both, plugin);
    return { execution, failed: events.filter((event) => event.event === 'plugin.failed') };
  };

  test('a missing registration records no plugin.failed for the missing handler', async () => {
    const { execution, failed } = await failures(demo({}));
    expect(execution.status).toBe('failed');
    expect(execution.error).toBe('plugin demo cannot run execution.starting for stage one');
    expect(failed).toHaveLength(0);
  });

  test('a throw records one plugin.failed with on_error ignore', async () => {
    const { execution, failed } = await failures(demo({
      'execution.starting': async () => { throw new Error('boom'); },
    }));
    expect(execution.status).toBe('failed');
    expect(failed).toHaveLength(1);
    expect(failed[0]?.data).toMatchObject({ reason: 'error', on_error: 'ignore', error: 'boom' });
  });
});

describe('chains commit each directive before the next runs', () => {
  const twoStages = `${plain}    probe: go\n    late: go\n`;
  const startingChain = `${plain}    early: go\n    lateStart: go\n`;

  test('execution.starting runs before any provider turn, and outcome.proposed after one', async () => {
    const scripted = new ScriptedClient([COMPLETE]);
    const seen: string[] = [];
    await run(both, demo({
      'execution.starting': async () => { seen.push(`starting:${scripted.calls.length}`); return proceed; },
      'outcome.proposed': async () => { seen.push(`proposed:${scripted.calls.length}`); return proceed; },
    }), [COMPLETE], scripted);
    expect(seen).toEqual(['starting:0', 'proposed:1']);
  });

  test('the first directive is on disk, in order, with its publication, before the second handler runs', async () => {
    const observed: Record<string, unknown> = {};
    const first = demo({
      'outcome.proposed': async () => ({
        directive: 'proceed', state: { n: 1 }, progress: { p: 1 },
        turn_files: [{ name: 'demo.md', content: 'one' }],
        events: [{ kind: 'demo.ran', payload: { n: 1 } }],
        publish: ['demo.md'],
        carry: [{ label: 'Demo report', path: 'demo.md' }],
      }),
    });
    const second = demo({
      'outcome.proposed': async (input) => {
        const directory = path.join(input.sessionDir, 'executions', '0001-one--attempt-01');
        const logged = readParsedEvents(path.join(input.sessionDir, 'events.jsonl')).map((event) => event.event);
        const saved = JSON.parse(readFileSync(path.join(directory, 'execution.json'), 'utf8')) as Record<string, unknown>;
        observed.file = readFileSync(path.join(directory, 'turns', '01', 'demo.md'), 'utf8');
        observed.published = readFileSync(path.join(directory, 'artifacts', 'demo.md'), 'utf8');
        observed.ran = logged.includes('demo.ran');
        observed.state = saved.plugin_state;
        observed.progress = saved.demo;
        observed.status = saved.status;
        return { directive: 'proceed', events: [{ kind: 'second.ran', payload: {} }] };
      },
    }, {}, 'second');
    const { result, execution, events } = await run(twoStages, [first, second]);
    expect(observed).toEqual({
      file: 'one', published: 'one', ran: true, state: { demo: { n: 1 } }, progress: { p: 1 }, status: 'running',
    });
    expect(execution.carry).toEqual([{ label: 'Demo report', path: 'demo.md' }]);
    const order = events.map((event) => event.event);
    expect(order.indexOf('demo.ran')).toBeLessThan(order.indexOf('second.ran'));
    expect(result.status).toBe('completed');
  });

  test('a proceed followed by a terminal directive keeps the earlier directive writes', async () => {
    const first = demo({
      'outcome.proposed': async () => ({
        directive: 'proceed', turn_files: [{ name: 'demo.md', content: 'kept' }], publish: ['demo.md'],
        events: [{ kind: 'demo.ran', payload: {} }], state: { n: 1 },
      }),
    });
    const second = demo({
      'outcome.proposed': async () => ({ directive: 'fail', reason: null, message: 'stop here' }),
    }, {}, 'second');
    const { execution, events, session } = await run(twoStages, [first, second]);
    const directory = path.join(session, 'executions', '0001-one--attempt-01');
    expect(execution.status).toBe('failed');
    expect(execution.plugin_state).toEqual({ demo: { n: 1 } });
    expect(readFileSync(path.join(directory, 'artifacts', 'demo.md'), 'utf8')).toBe('kept');
    expect(events.some((event) => event.event === 'demo.ran')).toBe(true);
  });

  test('a starting-point proceed publishes its files before the first turn', async () => {
    const scripted = new ScriptedClient([COMPLETE]);
    let published = false;
    const first = demo({
      'execution.starting': async () => ({
        directive: 'proceed', turn_files: [{ name: 'demo.md', content: 'early' }], publish: ['demo.md'],
      }),
    });
    const second = demo({
      'execution.starting': async (input) => {
        published = readFileSync(
          path.join(input.sessionDir, 'executions', '0001-one--attempt-01', 'artifacts', 'demo.md'), 'utf8',
        ) === 'early' && scripted.calls.length === 0;
        return proceed;
      },
    }, {}, 'second');
    await run(startingChain, [first, second], [COMPLETE], scripted);
    expect(published).toBe(true);
  });

  test('a cancellation in a later handler keeps what the earlier handler committed', async () => {
    const first = demo({
      'outcome.proposed': async () => ({ directive: 'proceed', events: [{ kind: 'demo.ran', payload: {} }] }),
    });
    const second = demo({
      'outcome.proposed': async () => {
        try {
          raiseCancellation(15);
        } catch {
          // The waiters were woken; the throw is for signal handlers.
        }
        return new Promise<LifecycleDirective>(() => undefined);
      },
    }, {}, 'second');
    const { result, events, execution } = await run(twoStages, [first, second]).finally(resetCancellation);
    expect(events.some((event) => event.event === 'demo.ran')).toBe(true);
    expect(execution.status).toBe('cancelled');
    expect(events.filter((event) => event.event === 'provider.cancelled')).toHaveLength(1);
    expect(result.stopReason).toBe('cancelled');
  }, 20_000);
});

describe('directive validation fails closed', () => {
  const failures = async (directive: () => unknown) => {
    const { execution, events } = await run(probed, demo({
      'outcome.proposed': (async () => directive()) as LifecycleHandler,
    }));
    return { execution, failed: events.filter((event) => event.event === 'plugin.failed') };
  };

  const circular = (): unknown => {
    const state: Record<string, unknown> = {};
    state.self = state;
    return { directive: 'proceed', state };
  };

  test.each([
    ['an unknown key', () => ({ directive: 'proceed', surprise: 1 })],
    ['a field of another variant', () => ({ directive: 'proceed', prompt: 'x' })],
    ['an inherited turn kind', () => ({ directive: 'continue', prompt: 'x', turn_kind: 'toString' })],
    ['an inherited reason', () => ({ directive: 'fail', reason: 'toString', message: 'm' })],
    ['a circular state', circular],
    ['a state that is not plain data', () => ({ directive: 'proceed', state: { value: undefined } })],
    ['a state with a function', () => ({ directive: 'proceed', state: { run: () => 1 } })],
    ['an undeclared turn file', () => ({ directive: 'proceed', turn_files: [{ name: 'other.md', content: 'x' }] })],
    ['an undeclared published file', () => ({ directive: 'proceed', publish: ['other.md'] })],
    ['a published file the turn does not have', () => ({ directive: 'proceed', publish: ['demo.md'] })],
    ['a publish on a fail directive', () => ({
      directive: 'fail', reason: null, message: 'm', turn_files: [{ name: 'demo.md', content: 'x' }], publish: ['demo.md'],
    })],
    ['a publish on a continue directive', () => ({
      directive: 'continue', prompt: 'x', turn_kind: 'nudge',
      turn_files: [{ name: 'demo.md', content: 'x' }], publish: ['demo.md'],
    })],
  ])('%s records one plugin.failed and a generic failure', async (_name, directive) => {
    const { execution, failed } = await failures(directive);
    expect(execution.status).toBe('failed');
    expect(execution.failure_reason).toBeUndefined();
    expect(execution.error).toBe('plugin demo cannot run outcome.proposed for stage one');
    expect(failed).toHaveLength(1);
    expect(failed[0]?.data).toMatchObject({ reason: 'invalid_intent', on_error: 'ignore' });
  });
});

/** A client whose `hangFrom`-th provider process never answers, as a killed process would, until cancelled. */
function hangingClient(workspacePid: string, hangFrom: number): ScriptedClient {
  const client = new ScriptedClient([COMPLETE, COMPLETE, COMPLETE]);
  const build = client.buildCommand.bind(client);
  let builds = 0;
  client.buildCommand = (input) => {
    builds += 1;
    if (builds !== hangFrom) return build(input);
    client.calls.push({
      model: input.model, workspace: input.workspace, prompt: input.prompt, agentId: input.agentId,
      newAgentId: input.newAgentId, promptFile: input.promptFile, options: { ...input.options },
    });
    const code = `require("fs").writeFileSync(${JSON.stringify(workspacePid)}, String(process.pid)); setInterval(() => {}, 1000);`;
    return { argv: [process.execPath, '-e', code] };
  };
  return client;
}

function cancelWhen(ready: () => boolean): NodeJS.Timeout {
  const timer = setInterval(() => {
    if (!ready()) return;
    clearInterval(timer);
    try {
      raiseCancellation(15);
    } catch {
      // The waiters were woken; the throw is for signal handlers.
    }
  }, 50);
  return timer;
}

describe('restarts', () => {
  const setupWorkspace = (workflow: string, ids = ['demo']) => {
    const workspace = tempDir('migent-lifecycle-restart-');
    mkdirSync(path.join(workspace, '.migent', 'workflows'), { recursive: true });
    writeFileSync(path.join(workspace, '.migent', 'config.yaml'), configOf(ids), 'utf8');
    writeFileSync(path.join(workspace, '.migent', 'workflows', 'wf.yaml'), workflow, 'utf8');
    return workspace;
  };
  const registryFor = (entry: Plugin): PluginRegistry => ({
    ids: () => [entry.manifest.id], get: (id) => (id === entry.manifest.id ? entry : undefined),
  });
  const executionJson = (workspace: string, sessionId: string): Record<string, unknown> =>
    JSON.parse(readFileSync(
      path.join(workspace, '.migent', 'sessions', sessionId, 'executions', '0001-one--attempt-01', 'execution.json'),
      'utf8',
    )) as Record<string, unknown>;
  const resume = (workspace: string, sessionId: string, runner: AgentToolRunner) => executeNamedWorkflow(
    workspace, { workflowId: 'wf', sessionId, resetRevisions: true, extensions: catalog }, runner,
  );

  test('an interrupted execution.starting runs again on restart', async () => {
    const workspace = setupWorkspace(`${plain}    early: go\n`);
    const starts: number[] = [];
    const entry = demo({
      'execution.starting': async (input) => {
        starts.push(input.turn);
        if (starts.length === 1) return new Promise<LifecycleDirective>(() => undefined);
        return proceed;
      },
    });
    const client = new ScriptedClient([COMPLETE]);
    const runner = new AgentToolRunner(registryOf({ fake: client }), 10);
    runner.pluginRegistry = registryFor(entry);
    const timer = cancelWhen(() => starts.length === 1);
    const first = await executeNamedWorkflow(workspace, { workflowId: 'wf', task: 'go', extensions: catalog }, runner)
      .finally(() => { clearInterval(timer); resetCancellation(); });
    expect(first.stopReason).toBe('cancelled');
    expect(client.calls).toHaveLength(0);
    expect(executionJson(workspace, first.sessionId).lifecycle_starting).toBeUndefined();
    const resumed = await resume(workspace, first.sessionId, runner);
    expect(resumed.stopReason).toBe('completed');
    expect(starts).toEqual([1, 1]);
    expect(client.calls).toHaveLength(1);
  }, 30_000);

  test('a committed execution.starting is not run again when the first turn was killed', async () => {
    const workspace = setupWorkspace(`${plain}    early: go\n`);
    const pidFile = path.join(workspace, 'pid');
    const starts: number[] = [];
    const entry = demo({ 'execution.starting': async (input) => { starts.push(input.turn); return proceed; } });
    const client = hangingClient(pidFile, 1);
    const runner = new AgentToolRunner(registryOf({ fake: client }), 10);
    runner.pluginRegistry = registryFor(entry);
    const timer = cancelWhen(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() !== '');
    const first = await executeNamedWorkflow(workspace, { workflowId: 'wf', task: 'go', extensions: catalog }, runner)
      .finally(() => { clearInterval(timer); resetCancellation(); });
    expect(first.stopReason).toBe('cancelled');
    expect(executionJson(workspace, first.sessionId).lifecycle_starting).toBe('done');
    const resumed = await resume(workspace, first.sessionId, runner);
    expect(resumed.stopReason).toBe('completed');
    expect(starts).toEqual([1]);
  }, 30_000);

  test('plugin state survives a restart of the same execution', async () => {
    const workspace = setupWorkspace(probed);
    const pidFile = path.join(workspace, 'pid');
    const states: unknown[] = [];
    const entry = demo({
      'outcome.proposed': async (input) => {
        states.push(input.state);
        return input.turn === 1
          ? { directive: 'continue', prompt: 'Again.', turn_kind: 'nudge', state: { seen: 1 } }
          : proceed;
      },
    });
    const client = hangingClient(pidFile, 2);
    const runner = new AgentToolRunner(registryOf({ fake: client }), 10);
    runner.pluginRegistry = registryFor(entry);
    const timer = cancelWhen(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() !== '');
    const first = await executeNamedWorkflow(workspace, { workflowId: 'wf', task: 'go', extensions: catalog }, runner)
      .finally(() => { clearInterval(timer); resetCancellation(); });
    expect(first.stopReason).toBe('cancelled');
    expect(executionJson(workspace, first.sessionId).plugin_state).toEqual({ demo: { seen: 1 } });
    const resumed = await resume(workspace, first.sessionId, runner);
    expect(resumed.stopReason).toBe('completed');
    // The restarted execution's outcome.proposed read the state the first run saved.
    expect(states).toEqual([null, { seen: 1 }]);
  }, 40_000);

  test('a new execution starts without the earlier execution state', async () => {
    const workspace = setupWorkspace(probed);
    const states: unknown[] = [];
    const entry = demo({
      'outcome.proposed': async (input) => {
        states.push(input.state);
        return states.length === 1
          ? { directive: 'fail', reason: null, message: 'again later', state: { seen: 1 } }
          : proceed;
      },
    });
    const client = new ScriptedClient([COMPLETE, COMPLETE]);
    const runner = new AgentToolRunner(registryOf({ fake: client }), 10);
    runner.pluginRegistry = registryFor(entry);
    const first = await executeNamedWorkflow(workspace, { workflowId: 'wf', task: 'go', extensions: catalog }, runner);
    expect(first.stopReason).toBe('stage_failed');
    expect(executionJson(workspace, first.sessionId).plugin_state).toEqual({ demo: { seen: 1 } });
    const retried = await executeNamedWorkflow(
      workspace,
      { workflowId: 'wf', sessionId: first.sessionId, resetRevisions: true, continueFailed: true, extensions: catalog },
      runner,
    );
    expect(retried.stopReason).toBe('completed');
    expect(states).toEqual([null, null]);
  }, 40_000);
});

describe('core verification and a trigger together', () => {
  const verified = `${probed}    verify:\n      - 'node -e "process.exit(0)"'\n`;

  test('a passing verify run still reaches the handler before the stage completes', async () => {
    const seen: string[] = [];
    const { result, session } = await run(verified, demo({
      'outcome.proposed': async (input) => {
        seen.push(`proposed:${input.turn}`);
        return proceed;
      },
    }));
    expect(seen).toEqual(['proposed:1']);
    expect(result.status).toBe('completed');
    expect(readFileSync(path.join(session, 'executions', '0001-one--attempt-01', 'artifacts', 'verify.md'), 'utf8'))
      .toContain('pass');
  });

  test('a missing handler fails the stage closed even when verify passed', async () => {
    const { execution } = await run(verified, demo({}));
    expect(execution.status).toBe('failed');
    expect(execution.error).toBe('plugin demo cannot run outcome.proposed for stage one');
  });
});

describe('carried files', () => {
  test('a carry reaches the next execution prompt as a labeled absolute path', async () => {
    const workspace = tempDir('migent-lifecycle-carry-');
    mkdirSync(path.join(workspace, '.migent', 'workflows'), { recursive: true });
    writeFileSync(path.join(workspace, '.migent', 'config.yaml'), configOf(['demo']), 'utf8');
    writeFileSync(path.join(workspace, '.migent', 'workflows', 'wf.yaml'), probed, 'utf8');
    let calls = 0;
    const entry = demo({
      'outcome.proposed': async () => {
        calls += 1;
        return calls === 1
          ? { directive: 'fail', reason: null, message: 'later', carry: [{ label: 'Demo report', path: 'notes/demo.md' }] }
          : proceed;
      },
    });
    const client = new ScriptedClient([COMPLETE, COMPLETE]);
    const runner = new AgentToolRunner(registryOf({ fake: client }), 10);
    runner.pluginRegistry = { ids: () => ['demo'], get: () => entry };
    const first = await executeNamedWorkflow(workspace, { workflowId: 'wf', task: 'go', extensions: catalog }, runner);
    expect(first.stopReason).toBe('stage_failed');
    expect(client.calls[0]?.prompt).not.toContain('Demo report');
    const second = await executeNamedWorkflow(
      workspace,
      { workflowId: 'wf', sessionId: first.sessionId, resetRevisions: true, continueFailed: true, extensions: catalog },
      runner,
    );
    expect(second.stopReason).toBe('completed');
    const expected = path.resolve(workspace, 'notes', 'demo.md');
    expect(client.calls.at(-1)?.prompt).toContain(`- Demo report: \`${expected}\``);
  }, 30_000);
});

describe('publication', () => {
  test('a rejected publication leaves no completed outcome and no copy', async () => {
    const { execution, session } = await run(probed, demo({
      'outcome.proposed': async () => ({ directive: 'proceed', publish: ['demo.md'] }),
    }));
    expect(execution.status).toBe('failed');
    expect(execution.error).toBe('plugin demo cannot run outcome.proposed for stage one');
    expect(existsSync(path.join(session, 'executions', '0001-one--attempt-01', 'artifacts', 'demo.md'))).toBe(false);
  });

  test('a directory named like a declared artifact is rejected before anything is published', async () => {
    const { execution, session, events } = await run(probed, demo({
      'outcome.proposed': async (input) => {
        mkdirSync(path.join(String(input.sessionDir), 'executions', '0001-one--attempt-01', 'turns', '01', 'demo.md'), {
          recursive: true,
        });
        return { directive: 'proceed', publish: ['demo.md'] };
      },
    }));
    expect(execution.status).toBe('failed');
    expect(execution.error).toBe('plugin demo cannot run outcome.proposed for stage one');
    expect(events.filter((event) => event.event === 'plugin.failed')).toHaveLength(1);
    expect(existsSync(path.join(session, 'executions', '0001-one--attempt-01', 'artifacts', 'demo.md'))).toBe(false);
  });

  test('a file written by an earlier directive of the same turn can be published by a later one', async () => {
    const first = demo({
      'outcome.proposed': async () => ({ directive: 'proceed', turn_files: [{ name: 'demo.md', content: 'earlier' }] }),
    });
    const second = demo({
      'outcome.proposed': async () => ({ directive: 'proceed', publish: ['demo.md'] }),
    }, {}, 'second');
    const { result, session } = await run(`${plain}    probe: go\n    late: go\n`, [first, second]);
    expect(result.status).toBe('completed');
    expect(readFileSync(path.join(session, 'executions', '0001-one--attempt-01', 'artifacts', 'demo.md'), 'utf8'))
      .toBe('earlier');
  });
});

describe('event schemas that constrain the logged sequence', () => {
  const withSeq = (seq: number | null): { entry: Plugin; extensions: ExtensionCatalog } => {
    const schema = seq === null ? open : {
      type: 'object', required: ['seq'], properties: { seq: { const: seq } },
    } as unknown as TSchema;
    const extensions: ExtensionCatalog = [{
      ...catalog[0]!, events: [{ kind: 'demo.ran', schema, traits: { folds: true } }],
    }];
    const base = demo({
      'outcome.proposed': async () => ({ directive: 'proceed', events: [{ kind: 'demo.ran', payload: {} }] }),
    });
    base.manifest.extensions = extensions[0];
    base.manifest.uses.operations = [{ target: 'lifecycle.run', phases: ['after'] }];
    const { activate } = base;
    base.activate = (options, migent) => {
      activate(options, migent);
      migent.operations.intercept('lifecycle.run', { after: async () => ({ kind: 'continue' }) });
    };
    return { entry: base, extensions };
  };

  const attempt = async (seq: number | null) => {
    const { entry, extensions } = withSeq(seq);
    const workspace = tempDir('migent-lifecycle-seq-');
    mkdirSync(path.join(workspace, '.migent', 'workflows'), { recursive: true });
    writeFileSync(path.join(workspace, '.migent', 'config.yaml'), configOf(['demo']), 'utf8');
    writeFileSync(path.join(workspace, '.migent', 'workflows', 'wf.yaml'), probed, 'utf8');
    const runner = new AgentToolRunner(registryOf({ fake: new ScriptedClient([COMPLETE]) }), 10);
    runner.pluginRegistry = { ids: () => ['demo'], get: () => entry } satisfies PluginRegistry;
    const result = await executeNamedWorkflow(workspace, { workflowId: 'wf', task: 'go', extensions }, runner);
    const events = readParsedEvents(path.join(workspace, '.migent', 'sessions', result.sessionId, 'events.jsonl'));
    return { result, events };
  };

  test('an after-interceptor that leaves the output alone does not move the checked sequence', async () => {
    const baseline = await attempt(null);
    const ran = baseline.events.find((event) => event.event === 'demo.ran');
    expect(ran?.seq).not.toBeNull();
    const logged = Number(ran?.seq);
    // Nothing constrains the open schema, so the recorded sequence is the one the log really assigned.
    const exact = await attempt(logged);
    expect(exact.result.stopReason).toBe('completed');
    expect(exact.events.find((event) => event.event === 'demo.ran')?.seq).toBe(logged);
    const off = await attempt(logged - 1);
    expect(off.result.stopReason).not.toBe('completed');
    expect(off.events.some((event) => event.event === 'demo.ran')).toBe(false);
    const failed = off.events.filter((event) => event.event === 'plugin.failed');
    expect(failed).toHaveLength(1);
    // One terminal verdict for the original hook: no success record, and the failure reuses the hook's id.
    const idOf = (event: { data?: unknown }) => (event.data as { invocation_id?: string } | undefined)?.invocation_id;
    const failedId = idOf(failed[0]!);
    expect(off.events.filter((event) => event.event === 'plugin.hook_invoked').map(idOf)).toContain(failedId);
    expect(off.events.filter((event) => event.event === 'plugin.decision').map(idOf)).not.toContain(failedId);
    // A match records its success on the hook's id, ahead of the declared event.
    const decisions = exact.events.filter((event) => event.event === 'plugin.decision');
    const hooks = exact.events.filter((event) => event.event === 'plugin.hook_invoked').map(idOf);
    expect(decisions.length).toBeGreaterThan(0);
    for (const decision of decisions) expect(hooks).toContain(idOf(decision));
    expect(exact.events.filter((event) => event.event === 'plugin.failed')).toHaveLength(0);
  }, 30_000);
});

describe('concurrent stages', () => {
  test('each hook keeps its own verdict and final check while another stage settles in between', async () => {
    const schema = {
      type: 'object', required: ['details'], properties: { details: { type: 'object', required: ['ok'] } },
    } as unknown as TSchema;
    const extensions: ExtensionCatalog = [{ ...catalog[0]!, events: [{ kind: 'demo.ran', schema, traits: { folds: true } }] }];
    const plugin = demo({
      'outcome.proposed': async (input) => ({
        directive: 'proceed',
        events: [{ kind: 'demo.ran', payload: input.stage === 'b' ? { ok: true } : {} }],
      }),
    });
    plugin.manifest.extensions = extensions[0];
    plugin.manifest.uses.operations = [{ target: 'lifecycle.run', phases: ['after'] }];
    const { activate } = plugin;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let arrivals = 0;
    plugin.activate = (options, migent) => {
      activate(options, migent);
      migent.operations.intercept('lifecycle.run', {
        after: async () => {
          arrivals += 1;
          if (arrivals === 1) {
            // The first stage waits until the second one has reached its interceptor, then lets it settle first.
            await gate;
            await new Promise((resolve) => { setTimeout(resolve, 200); });
          } else {
            release();
          }
          return { kind: 'continue' };
        },
      });
    };
    const workspace = tempDir('migent-lifecycle-par-');
    mkdirSync(path.join(workspace, '.migent', 'workflows'), { recursive: true });
    writeFileSync(path.join(workspace, '.migent', 'config.yaml'), configOf(['demo']), 'utf8');
    writeFileSync(path.join(workspace, '.migent', 'workflows', 'wf.yaml'), [
      'schema_version: 8', 'id: wf', 'concurrency: 2', 'stages:',
      '  - id: a', '    role: developer', '    probe: go',
      '  - id: b', '    role: developer', '    probe: go', '',
    ].join('\n'), 'utf8');
    const runner = new AgentToolRunner(registryOf({ fake: new ScriptedClient([COMPLETE, COMPLETE]) }), 10);
    runner.pluginRegistry = { ids: () => ['demo'], get: () => plugin } satisfies PluginRegistry;
    const result = await executeNamedWorkflow(workspace, { workflowId: 'wf', task: 'go', extensions }, runner);
    const events = readParsedEvents(path.join(workspace, '.migent', 'sessions', result.sessionId, 'events.jsonl'));
    type Data = { invocation_id?: string; hook?: string };
    const dataOf = (event: { data?: unknown }) => (event.data ?? {}) as Data;
    const ran = events.filter((event) => event.event === 'demo.ran');
    expect(ran).toHaveLength(1);
    expect((ran[0]?.raw as { details?: { ok?: boolean } }).details?.ok).toBe(true);
    const hooks = events.filter((event) => event.event === 'plugin.hook_invoked' && dataOf(event).hook === 'outcome.proposed')
      .map((event) => dataOf(event).invocation_id);
    expect(hooks).toHaveLength(2);
    const verdicts = events.filter((event) => event.event === 'plugin.decision' || event.event === 'plugin.failed')
      .map((event) => dataOf(event).invocation_id);
    for (const id of hooks) expect(verdicts.filter((verdict) => verdict === id)).toHaveLength(1);
    expect(events.filter((event) => event.event === 'plugin.failed')).toHaveLength(1);
  }, 30_000);

  test('stages leaving interception together keep each verdict and declared event adjacent in the log', async () => {
    const plugin = demo({
      'outcome.proposed': async () => ({ directive: 'proceed', events: [{ kind: 'demo.ran', payload: {} }] }),
    });
    plugin.manifest.uses.operations = [{ target: 'lifecycle.run', phases: ['after'] }];
    const { activate } = plugin;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let arrivals = 0;
    plugin.activate = (options, migent) => {
      activate(options, migent);
      migent.operations.intercept('lifecycle.run', {
        after: async () => {
          arrivals += 1;
          if (arrivals === 2) release();
          await gate;
          return { kind: 'continue' };
        },
      });
    };
    const workspace = tempDir('migent-lifecycle-par-');
    mkdirSync(path.join(workspace, '.migent', 'workflows'), { recursive: true });
    writeFileSync(path.join(workspace, '.migent', 'config.yaml'), configOf(['demo']), 'utf8');
    writeFileSync(path.join(workspace, '.migent', 'workflows', 'wf.yaml'), [
      'schema_version: 8', 'id: wf', 'concurrency: 2', 'stages:',
      '  - id: a', '    role: developer', '    probe: go',
      '  - id: b', '    role: developer', '    probe: go', '',
    ].join('\n'), 'utf8');
    const runner = new AgentToolRunner(registryOf({ fake: new ScriptedClient([COMPLETE, COMPLETE]) }), 10);
    runner.pluginRegistry = { ids: () => ['demo'], get: () => plugin } satisfies PluginRegistry;
    const result = await executeNamedWorkflow(workspace, { workflowId: 'wf', task: 'go', extensions: catalog }, runner);
    const events = readParsedEvents(path.join(workspace, '.migent', 'sessions', result.sessionId, 'events.jsonl'));
    const ran = events.filter((event) => event.event === 'demo.ran');
    expect(ran).toHaveLength(2);
    const lifecycle = (event: { event: string; data?: unknown }): boolean => event.event === 'plugin.decision'
      && (event.data as { proposed?: { kind?: string }[] }).proposed?.[0]?.kind === 'lifecycle';
    const pairs = events.filter((event) => event.event === 'demo.ran' || lifecycle(event)).map((event) => event.event);
    expect(pairs).toEqual(['plugin.decision', 'demo.ran', 'plugin.decision', 'demo.ran']);
    for (const item of ran) {
      expect(lifecycle(events.find((event) => event.seq === Number(item.seq) - 1)!)).toBe(true);
    }
  }, 30_000);
});
