import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import type {
  ExtensionCatalog, LifecycleHandler, Plugin, PluginInterceptor, PluginRegistry, TSchema,
} from '@nodeint/migent-contracts';
import { raiseCancellation, resetCancellation, VerifyRunner } from '@nodeint/migent-kernel';
import { readParsedEvents } from '@nodeint/migent-session';
import { afterEach, describe, expect, test } from 'vitest';

import { AgentToolRunner, executeNamedWorkflow } from '../src/index.ts';
import { registryOf, ScriptedClient, tempDir } from './support.ts';

const open = { type: 'object' } as unknown as TSchema;
const stageSchema = {
  type: 'object', properties: { probe: { type: ['string', 'null'] } },
} as unknown as Extract<ExtensionCatalog[number]['fields']['stage'], object>;

const catalog: ExtensionCatalog = [{
  plugin: 'demo',
  version: 1,
  fields: { stage: stageSchema },
  triggers: { 'outcome.proposed': 'probe' },
  events: [
    { kind: 'demo.started', schema: open, traits: { folds: true } },
    { kind: 'demo.beat', schema: open, traits: { folds: true, skipsStatusWrite: true } },
  ],
  files: { names: ['demo.md'] },
  progress_field: 'demo',
  turn_kinds: { nudge: { plain: 'Nudge the plain way.', handoff: 'Nudge the handoff way.' } },
}];

const CONFIG = 'agents:\n  fake:\n    client: { type: fake }\n    model: m1\nroles:\n  developer:\n    agent: fake\n'
  + 'plugins:\n  demo:\n    enabled: true\n';
const WORKFLOW = 'schema_version: 8\nid: wf\nstages:\n  - id: one\n    role: developer\n    probe: go\n';
const COMPLETE = 'status: complete\n\ndone';

type Shape = {
  commands?: boolean; register?: boolean; failActivation?: boolean;
  intercept?: { target: string; interceptor: PluginInterceptor };
};

const plugin = (handler: LifecycleHandler, uses: Shape = {}): Plugin => ({
  manifest: {
    id: 'demo', version: '1.0.0', apiVersion: { major: 1, minor: 5 }, advisory: false, configSchema: open,
    uses: {
      operations: uses.intercept === undefined ? [] : [{ target: uses.intercept.target, phases: ['before', 'after'] }],
      events: [], session: [], artifacts: [], agents: false, config: [],
      lifecycle: ['outcome.proposed'], commands: uses.commands ?? true,
    },
    extensions: catalog[0],
  },
  activate: (_options, migent) => {
    if (uses.failActivation === true) throw new Error('activation failed');
    if (uses.intercept !== undefined) migent.operations.intercept(uses.intercept.target, uses.intercept.interceptor);
    if (uses.register !== false) migent.lifecycle.on('outcome.proposed', handler);
  },
});

function setup(options: { timeout?: number; onError?: string; enabled?: boolean } = {}) {
  const workspace = tempDir('migent-lifecycle-commands-');
  mkdirSync(path.join(workspace, '.migent', 'workflows'), { recursive: true });
  const extra = options.timeout === undefined ? '' : `    timeout_sec: ${options.timeout}\n`;
  const onError = options.onError === undefined ? '' : `    on_error: ${options.onError}\n`;
  const config = options.enabled === false ? CONFIG.replace('enabled: true', 'enabled: false') : CONFIG;
  writeFileSync(path.join(workspace, '.migent', 'config.yaml'), config + onError + extra, 'utf8');
  writeFileSync(path.join(workspace, '.migent', 'workflows', 'wf.yaml'), WORKFLOW, 'utf8');
  return workspace;
}

const registry = (entry: Plugin): PluginRegistry => ({
  ids: () => ['demo'], get: (id) => (id === 'demo' ? entry : undefined),
});

async function start(
  workspace: string,
  entry: Plugin,
  replies = [COMPLETE],
  verifyRunner: VerifyRunner = new VerifyRunner(),
) {
  const client = new ScriptedClient(replies);
  const runner = new AgentToolRunner(registryOf({ fake: client }), 10, verifyRunner);
  runner.pluginRegistry = registry(entry);
  const result = await executeNamedWorkflow(workspace, { workflowId: 'wf', task: 'go', extensions: catalog }, runner);
  return { result, runner, client };
}

const sessionDir = (workspace: string, sessionId: string): string =>
  path.join(workspace, '.migent', 'sessions', sessionId);

const executionOf = (workspace: string, sessionId: string, id = '0001-one--attempt-01') =>
  JSON.parse(readFileSync(path.join(sessionDir(workspace, sessionId), 'executions', id, 'execution.json'), 'utf8')) as
    Record<string, unknown>;

const node = (code: string): string => `"${process.execPath}" -e ${JSON.stringify(code)}`;

const run = (handler: LifecycleHandler) => async (...args: Parameters<LifecycleHandler>) => handler(...args);

const commandsInput = (commands: string[]) => ({
  commands,
  timeout_sec: null,
  started_event: { kind: 'demo.started', payload: { commands } },
  heartbeat_event: { kind: 'demo.beat' },
});

afterEach(() => { resetCancellation(); });

describe('commands.run', () => {
  test('records the declared started event before launching, and returns the raw results', async () => {
    const workspace = setup();
    const marker = path.join(workspace, 'launched');
    const seen: { events: string[]; result?: unknown } = { events: [] };
    const entry = plugin(run(async (input, call) => {
      const result = await call.commands.run(commandsInput([node(`require('fs').writeFileSync(${JSON.stringify(marker)}, '1')`)]));
      seen.result = result;
      return { directive: 'proceed', events: [] };
    }));
    const { result } = await start(workspace, entry);
    const events = readParsedEvents(path.join(sessionDir(workspace, result.sessionId), 'events.jsonl'))
      .map((event) => event.event);
    expect(existsSync(marker)).toBe(true);
    expect(events.indexOf('demo.started')).toBeGreaterThan(-1);
    expect(events.indexOf('demo.started')).toBeLessThan(events.indexOf('execution.completed'));
    expect(seen.result).toMatchObject({ infra_error: null, commands: [{ status: 'pass', exit_code: 0 }] });
  });

  test('is refused without uses.commands, and the stage fails closed', async () => {
    const workspace = setup();
    const entry = plugin(run(async (_input, call) => {
      await call.commands.run(commandsInput([node('0')]));
      return { directive: 'proceed' };
    }), { commands: false });
    const { result } = await start(workspace, entry);
    const failed = readParsedEvents(path.join(sessionDir(workspace, result.sessionId), 'events.jsonl'))
      .filter((event) => event.event === 'plugin.failed');
    expect(executionOf(workspace, result.sessionId).status).toBe('failed');
    expect(failed).toHaveLength(1);
    expect(failed[0]?.data).toMatchObject({ reason: 'error', on_error: 'ignore' });
  });

  test('an ignored refusal before launch does not become an unhandled rejection', async () => {
    const unhandled: unknown[] = [];
    const listener = (reason: unknown): void => { unhandled.push(reason); };
    process.on('unhandledRejection', listener);
    try {
      const refusals = [
        { commands: false, input: commandsInput([node('0')]) },
        { commands: true, input: { ...commandsInput([node('0')]), started_event: { kind: 'demo.other', payload: {} } } },
      ];
      for (const refusal of refusals) {
        const workspace = setup();
        const entry = plugin(run(async (_input, call) => {
          void call.commands.run(refusal.input);
          return { directive: 'proceed' };
        }), { commands: refusal.commands });
        const { result } = await start(workspace, entry);
        expect(result.stopReason).toBe('completed');
      }
      await new Promise((resolve) => { setTimeout(resolve, 50); });
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', listener);
    }
  });

  test('an undeclared started event is refused', async () => {
    const workspace = setup();
    const entry = plugin(run(async (_input, call) => {
      await call.commands.run({ ...commandsInput([node('0')]), started_event: { kind: 'demo.other', payload: {} } });
      return { directive: 'proceed' };
    }));
    const { result } = await start(workspace, entry);
    expect(executionOf(workspace, result.sessionId).status).toBe('failed');
  });
});

describe('the commands.run operation', () => {
  const observe = (seen: { before: unknown[]; after: unknown[] }): PluginInterceptor => ({
    before: async (request) => { seen.before.push(request); return { kind: 'continue' }; },
    after: async (outcome) => { seen.after.push(outcome); return { kind: 'continue' }; },
  });

  test('is a distinct operation an interceptor can observe, and no field of it can be patched', async () => {
    const workspace = setup();
    const seen: { before: unknown[]; after: unknown[] } = { before: [], after: [] };
    const interceptor: PluginInterceptor = {
      ...observe(seen),
      before: async (request) => {
        seen.before.push(request);
        return { kind: 'patch', fields: { commands: [] } };
      },
    };
    const entry = plugin(run(async (_input, call) => {
      const outcome = await call.commands.run(commandsInput([node('0')]));
      return { directive: 'proceed', events: [], state: { commands: outcome.commands.length } };
    }), { intercept: { target: 'commands.run', interceptor } });
    const { result } = await start(workspace, entry);
    // The patch is rejected as undeclared, so the commands still ran and the stage completes.
    expect(result.stopReason).toBe('completed');
    expect(seen.before).toHaveLength(1);
    expect(seen.before[0]).toMatchObject({ commands: [expect.any(String)], timeout_sec: null });
    expect(seen.after).toHaveLength(1);
    expect(executionOf(workspace, result.sessionId).plugin_state).toEqual({ demo: { commands: 1 } });
    const failed = readParsedEvents(path.join(sessionDir(workspace, result.sessionId), 'events.jsonl'))
      .filter((event) => event.event === 'plugin.failed');
    expect(failed.map((event) => event.data.reason)).toEqual(['invalid_intent']);
  }, 30_000);

  /** A catalog whose heartbeat schema constrains the values the runner really emits. */
  type Beat = { entry: (handler: LifecycleHandler) => Plugin; catalog: ExtensionCatalog };
  const withBeat = (
    details: Record<string, unknown>,
    envelope: Record<string, unknown> = {},
    started: Record<string, unknown> = open as Record<string, unknown>,
  ): Beat => {
    const schema = {
      type: 'object', required: ['details'], properties: { details: { type: 'object', ...details } }, ...envelope,
    };
    const custom: ExtensionCatalog = [{
      ...catalog[0]!,
      events: [
        { kind: 'demo.started', schema: started as unknown as TSchema, traits: { folds: true } },
        { kind: 'demo.beat', schema: schema as unknown as TSchema, traits: { folds: true, skipsStatusWrite: true } },
      ],
    }];
    return {
      catalog: custom,
      entry: (handler) => {
        const base = plugin(handler);
        base.manifest.extensions = custom[0];
        return base;
      },
    };
  };

  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  const hold = (pidFile: string, seconds: number) => node(
    `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, ${seconds * 1000})`,
  );

  test('a heartbeat record that fails its declared schema stops the command and fails the stage closed', async () => {
    const workspace = setup();
    const pidFile = path.join(workspace, 'pid');
    // The real turn is 1, so a schema accepting only turn 0 (the old sample) rejects every record that is emitted.
    const { entry, catalog: custom } = withBeat({ required: ['turn'], properties: { turn: { const: 0 } } });
    const runner = new AgentToolRunner(registryOf({ fake: new ScriptedClient([COMPLETE]) }), 10, new VerifyRunner(0.2));
    runner.pluginRegistry = registry(entry(run(async (_input, call) => {
      await call.commands.run(commandsInput([hold(pidFile, 30)]));
      return { directive: 'proceed' };
    })));
    const result = await executeNamedWorkflow(workspace, { workflowId: 'wf', task: 'go', extensions: custom }, runner);
    const events = readParsedEvents(path.join(sessionDir(workspace, result.sessionId), 'events.jsonl'));
    const failed = events.filter((event) => event.event === 'plugin.failed');
    expect(executionOf(workspace, result.sessionId).status).toBe('failed');
    expect(failed).toHaveLength(1);
    expect(failed[0]?.data).toMatchObject({ reason: 'error', on_error: 'ignore' });
    expect(events.some((event) => event.event === 'demo.beat')).toBe(false);
    const pid = Number(readFileSync(pidFile, 'utf8'));
    expect(alive(pid)).toBe(false);
    expect(executionOf(workspace, result.sessionId).provider_endpoint ?? null).toBeNull();
  }, 30_000);

  test('a heartbeat schema that rejects the old sample but accepts the real record still runs the command', async () => {
    const workspace = setup();
    // The real record has a positive turn and elapsed time; the old sample (zeros) would have been refused.
    const { entry, catalog: custom } = withBeat({
      required: ['turn', 'command', 'elapsed_seconds'],
      properties: { turn: { minimum: 1 }, command: { minLength: 1 }, elapsed_seconds: { type: 'number' } },
    });
    const runner = new AgentToolRunner(registryOf({ fake: new ScriptedClient([COMPLETE]) }), 10, new VerifyRunner(0.2));
    runner.pluginRegistry = registry(entry(run(async (_input, call) => {
      await call.commands.run(commandsInput([node('setTimeout(() => {}, 900)')]));
      return { directive: 'proceed' };
    })));
    const result = await executeNamedWorkflow(workspace, { workflowId: 'wf', task: 'go', extensions: custom }, runner);
    const events = readParsedEvents(path.join(sessionDir(workspace, result.sessionId), 'events.jsonl'));
    expect(result.stopReason).toBe('completed');
    expect(events.filter((event) => event.event === 'demo.beat').length).toBeGreaterThan(0);
  }, 30_000);

  test('a heartbeat envelope constraint is checked against the record the reporter writes', async () => {
    const workspace = setup();
    const { entry, catalog: custom } = withBeat({}, { required: ['details', 'summary'] });
    const runner = new AgentToolRunner(registryOf({ fake: new ScriptedClient([COMPLETE]) }), 10, new VerifyRunner(0.2));
    runner.pluginRegistry = registry(entry(run(async (_input, call) => {
      await call.commands.run(commandsInput([node('setTimeout(() => {}, 900)')]));
      return { directive: 'proceed' };
    })));
    const result = await executeNamedWorkflow(workspace, { workflowId: 'wf', task: 'go', extensions: custom }, runner);
    const events = readParsedEvents(path.join(sessionDir(workspace, result.sessionId), 'events.jsonl'));
    expect(result.stopReason).toBe('completed');
    expect(events.filter((event) => event.event === 'demo.beat').length).toBeGreaterThan(0);
  }, 30_000);

  test('a heartbeat schema that forbids the summary the reporter writes fails closed', async () => {
    const workspace = setup();
    const { entry, catalog: custom } = withBeat({}, { not: { required: ['summary'] } });
    const runner = new AgentToolRunner(registryOf({ fake: new ScriptedClient([COMPLETE]) }), 10, new VerifyRunner(0.2));
    runner.pluginRegistry = registry(entry(run(async (_input, call) => {
      await call.commands.run(commandsInput([node('setTimeout(() => {}, 900)')]));
      return { directive: 'proceed' };
    })));
    const result = await executeNamedWorkflow(workspace, { workflowId: 'wf', task: 'go', extensions: custom }, runner);
    const events = readParsedEvents(path.join(sessionDir(workspace, result.sessionId), 'events.jsonl'));
    expect(executionOf(workspace, result.sessionId).status).toBe('failed');
    expect(events.some((event) => event.event === 'demo.beat')).toBe(false);
  }, 30_000);

  test('a rejected outstanding command leaves one lifecycle failure and no unhandled rejection', async () => {
    const workspace = setup();
    const unhandled: unknown[] = [];
    const listener = (reason: unknown): void => { unhandled.push(reason); };
    process.on('unhandledRejection', listener);
    const { entry, catalog: custom } = withBeat({ required: ['turn'], properties: { turn: { const: 0 } } });
    const runner = new AgentToolRunner(registryOf({ fake: new ScriptedClient([COMPLETE]) }), 10, new VerifyRunner(0.2));
    runner.pluginRegistry = registry(entry(run(async (_input, call) => {
      void call.commands.run(commandsInput([node('setTimeout(() => {}, 900)')]));
      return { directive: 'proceed' };
    })));
    try {
      const result = await executeNamedWorkflow(workspace, { workflowId: 'wf', task: 'go', extensions: custom }, runner);
      await new Promise((resolve) => { setTimeout(resolve, 50); });
      const events = readParsedEvents(path.join(sessionDir(workspace, result.sessionId), 'events.jsonl'));
      expect(events.filter((event) => event.event === 'plugin.failed')).toHaveLength(1);
      expect(executionOf(workspace, result.sessionId).status).toBe('failed');
      expect(executionOf(workspace, result.sessionId).provider_endpoint ?? null).toBeNull();
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', listener);
    }
  }, 30_000);

  test('a schema constraining the log-owned envelope is checked against the logged record', async () => {
    const workspace = setup();
    const { entry, catalog: custom } = withBeat({}, { required: ['v', 'seq'], properties: { v: { const: 2 } } });
    const runner = new AgentToolRunner(registryOf({ fake: new ScriptedClient([COMPLETE]) }), 10, new VerifyRunner(0.2));
    runner.pluginRegistry = registry(entry(run(async (_input, call) => {
      await call.commands.run(commandsInput([node('setTimeout(() => {}, 900)')]));
      return { directive: 'proceed' };
    })));
    const result = await executeNamedWorkflow(workspace, { workflowId: 'wf', task: 'go', extensions: custom }, runner);
    const events = readParsedEvents(path.join(sessionDir(workspace, result.sessionId), 'events.jsonl'));
    expect(result.stopReason).toBe('completed');
    expect(events.filter((event) => event.event === 'demo.beat').length).toBeGreaterThan(0);
  }, 30_000);

  test('a start event that fails its schema prevents the launch, and one that fits at its stamp runs', async () => {
    const marker = path.join(setup(), 'launched');
    const launch = (started: Record<string, unknown>) => {
      const workspace = setup();
      const { entry, catalog: custom } = withBeat({}, {}, started);
      const client = registryOf({ fake: new ScriptedClient([COMPLETE]) });
      const runner = new AgentToolRunner(client, 10, new VerifyRunner(0.2));
      runner.pluginRegistry = registry(entry(run(async (_input, call) => {
        await call.commands.run(commandsInput([node(`require('fs').writeFileSync(${JSON.stringify(marker)}, '1')`)]));
        return { directive: 'proceed' };
      })));
      return executeNamedWorkflow(workspace, { workflowId: 'wf', task: 'go', extensions: custom }, runner)
        .then((result) => ({ workspace, result }));
    };
    const rejected = await launch({ type: 'object', required: ['v'], properties: { v: { const: 1 } } });
    expect(existsSync(marker)).toBe(false);
    expect(executionOf(rejected.workspace, rejected.result.sessionId).status).toBe('failed');
    const accepted = await launch({ type: 'object', required: ['v', 'timestamp'], properties: { v: { const: 2 } } });
    expect(existsSync(marker)).toBe(true);
    expect(accepted.result.stopReason).toBe('completed');
  }, 30_000);

  test('two overlapping calls are refused, so one command owns the endpoint', async () => {
    const workspace = setup();
    const entry = plugin(run(async (_input, call) => {
      const first = call.commands.run(commandsInput([node('setTimeout(() => {}, 600)')]));
      const second = call.commands.run(commandsInput([node('0')])).then(() => 'ran', (error: Error) => error.message);
      await first;
      return { directive: 'proceed', state: { second: await second } };
    }));
    const { result } = await start(workspace, entry);
    expect(result.stopReason).toBe('completed');
    expect(executionOf(workspace, result.sessionId).plugin_state).toEqual({
      demo: { second: 'commands.run is already running for this invocation.' },
    });
  }, 30_000);

  test('a handler that returns with a command outstanding fails the stage after the command has stopped', async () => {
    const workspace = setup();
    const marker = path.join(workspace, 'finished');
    const entry = plugin(run(async (_input, call) => {
      void call.commands.run(commandsInput([node(
        `setTimeout(() => require('fs').writeFileSync(${JSON.stringify(marker)}, '1'), 700)`,
      )]));
      return { directive: 'proceed' };
    }));
    const { result } = await start(workspace, entry);
    const failed = readParsedEvents(path.join(sessionDir(workspace, result.sessionId), 'events.jsonl'))
      .filter((event) => event.event === 'plugin.failed');
    // The command ran to its end before the invocation settled, and its directive was not committed.
    expect(existsSync(marker)).toBe(true);
    expect(executionOf(workspace, result.sessionId).status).toBe('failed');
    expect(failed).toHaveLength(1);
    expect(failed[0]?.data).toMatchObject({ reason: 'error', on_error: 'ignore' });
    expect(String(failed[0]?.data.error)).toContain('still running');
  }, 30_000);

  test('a handler that throws with a command outstanding is not settled until the command has stopped', async () => {
    const workspace = setup();
    const marker = path.join(workspace, 'finished');
    const entry = plugin(run(async (_input, call) => {
      void call.commands.run(commandsInput([node(
        `setTimeout(() => require('fs').writeFileSync(${JSON.stringify(marker)}, '1'), 700)`,
      )]));
      throw new Error('boom');
    }));
    const { result } = await start(workspace, entry);
    expect(existsSync(marker)).toBe(true);
    expect(executionOf(workspace, result.sessionId).status).toBe('failed');
    expect(executionOf(workspace, result.sessionId).provider_endpoint ?? null).toBeNull();
  }, 30_000);

  test('each command run keeps its own logs, and the core verify report still points at its own', async () => {
    const workspace = setup();
    writeFileSync(
      path.join(workspace, '.migent', 'workflows', 'wf.yaml'),
      `${WORKFLOW}    verify:\n      - 'node -e "console.log(1)"'\n`,
      'utf8',
    );
    const entry = plugin(run(async (_input, call) => {
      const first = await call.commands.run(commandsInput([node('console.log("first output")')]));
      const second = await call.commands.run(commandsInput([node('console.log("second output")')]));
      return { directive: 'proceed', state: { logs: [first.commands[0]?.log, second.commands[0]?.log] } };
    }));
    const { result } = await start(workspace, entry);
    const execution = path.join(sessionDir(workspace, result.sessionId), 'executions', '0001-one--attempt-01');
    const saved = executionOf(workspace, result.sessionId);
    const [firstLog, secondLog] = (saved.plugin_state as { demo: { logs: string[] } }).demo.logs;
    expect(firstLog).not.toBe(secondLog);
    expect(readFileSync(path.join(execution, firstLog!), 'utf8')).toContain('first output');
    expect(readFileSync(path.join(execution, secondLog!), 'utf8')).toContain('second output');
    const report = readFileSync(path.join(execution, 'artifacts', 'verify.md'), 'utf8');
    const coreLog = /log: (\S+)/.exec(report)?.[1];
    expect(coreLog).toBe('turns/01/commands/01.log');
    expect(readFileSync(path.join(execution, coreLog!), 'utf8')).toContain('1');
  }, 30_000);
});

describe('the deadline', () => {
  test('excludes the time spent inside commands.run', async () => {
    const workspace = setup({ timeout: 1 });
    const entry = plugin(run(async (_input, call) => {
      await call.commands.run(commandsInput([node('setTimeout(() => {}, 1600)')]));
      return { directive: 'proceed' };
    }));
    const { result } = await start(workspace, entry);
    expect(executionOf(workspace, result.sessionId).status).toBe('completed');
  }, 20_000);

  test('fails the execution when the handler itself runs past it, even when on_error is stop', async () => {
    const workspace = setup({ timeout: 1 });
    writeFileSync(
      path.join(workspace, '.migent', 'config.yaml'),
      CONFIG.replace('enabled: true', 'enabled: true\n    on_error: stop') + '    timeout_sec: 1\n',
      'utf8',
    );
    const entry = plugin(run(async () => {
      await new Promise((resolve) => { setTimeout(resolve, 3000); });
      return { directive: 'proceed' };
    }));
    const { result } = await start(workspace, entry);
    const events = readParsedEvents(path.join(sessionDir(workspace, result.sessionId), 'events.jsonl'));
    const failed = events.filter((event) => event.event === 'plugin.failed');
    expect(executionOf(workspace, result.sessionId).status).toBe('failed');
    expect(failed).toHaveLength(1);
    expect(failed[0]?.data).toMatchObject({ reason: 'timeout', on_error: 'ignore' });
    expect(readParsedEvents(path.join(sessionDir(workspace, result.sessionId), 'events.jsonl'))
      .some((event) => event.event === 'session.plugin_hold')).toBe(false);
    expect(result.stopReason).not.toBe('plugin_hold');
  }, 20_000);
});

describe('cancellation', () => {
  test('inside commands.run leaves the started event and the cancelled writes, and is not a plugin failure', async () => {
    const workspace = setup();
    const pidFile = path.join(workspace, 'pid');
    const entry = plugin(run(async (_input, call) => {
      await call.commands.run(commandsInput([node(
        `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 30000)`,
      )]));
      return { directive: 'proceed' };
    }));
    const timer = setInterval(() => {
      if (!existsSync(pidFile) || readFileSync(pidFile, 'utf8').trim() === '') return;
      clearInterval(timer);
      try {
        raiseCancellation(15);
      } catch {
        // The waiters were woken; the throw is for signal handlers.
      }
    }, 50);
    const { result } = await start(workspace, entry).finally(() => { clearInterval(timer); });
    const { sessionId } = result;
    expect(result.stopReason).toBe('cancelled');
    const events = readParsedEvents(path.join(sessionDir(workspace, sessionId), 'events.jsonl'));
    expect(events.some((event) => event.event === 'demo.started')).toBe(true);
    expect(events.some((event) => event.event === 'plugin.failed')).toBe(false);
    expect(events.filter((event) => event.event === 'provider.cancelled')).toHaveLength(1);
    const saved = executionOf(workspace, sessionId);
    expect(saved.status).toBe('cancelled');
    expect(saved.provider_endpoint ?? null).toBeNull();
    expect(saved.provider_pid ?? null).toBeNull();
  }, 30_000);
});

describe('recovery', () => {
  const MESSAGE = 'plugin demo cannot run outcome.proposed for stage one';

  type Failure = {
    name: string;
    entry: () => Plugin;
    options?: { enabled?: boolean; timeout?: number };
    /** An activation failure under stop or fail holds before any execution exists, so only the default applies. */
    onErrors?: readonly (string | undefined)[];
    /** `plugin.failed` records expected for the outcome.proposed point (activation failures have their own). */
    failed: number;
    /** The session froze the plugin as disabled, so a retry makes a new attempt that fails closed the same way. */
    frozenOff?: boolean;
    reason?: string;
  };

  const withSurprise = { directive: 'proceed' as const, surprise: 1 };
  const healthy = (): Plugin => plugin(run(async () => ({ directive: 'proceed' })));
  const hang = run(() => new Promise(() => undefined));
  const failures: readonly Failure[] = [
    { name: 'an inactive plugin', entry: healthy, options: { enabled: false }, failed: 0, frozenOff: true },
    {
      name: 'a failed activation',
      entry: () => plugin(run(async () => ({ directive: 'proceed' })), { failActivation: true }), failed: 0,
      onErrors: [undefined],
    },
    { name: 'no handler for the point', entry: () => plugin(hang, { register: false }), failed: 0 },
    {
      name: 'a throw', entry: () => plugin(run(async () => { throw new Error('boom'); })), failed: 1, reason: 'error',
    },
    {
      name: 'an invalid directive',
      entry: () => plugin(run(async () => withSurprise)),
      failed: 1,
      reason: 'invalid_intent',
    },
    { name: 'a deadline', entry: () => plugin(hang), options: { timeout: 1 }, failed: 1, reason: 'timeout' },
  ];

  const onErrors: readonly (string | undefined)[] = [undefined, 'stop', 'fail'];

  describe.each(failures)('$name', (failure) => {
    test.each(failure.onErrors ?? onErrors)('fails the stage closed with on_error %s, holds nothing, and retries', async (onError) => {
      const workspace = setup({ ...failure.options, ...(onError === undefined ? {} : { onError }) });
      const { result } = await start(workspace, failure.entry(), [COMPLETE, COMPLETE]);
      const { sessionId } = result;
      const execution = executionOf(workspace, sessionId);
      const events = readParsedEvents(path.join(sessionDir(workspace, sessionId), 'events.jsonl'));
      const status = JSON.parse(readFileSync(path.join(sessionDir(workspace, sessionId), 'status.json'), 'utf8')) as
        Record<string, unknown>;
      expect(execution.status).toBe('failed');
      expect(execution.error).toBe(MESSAGE);
      expect(execution.failure_reason).toBeUndefined();
      const proposed = events.filter((event) => event.event === 'plugin.failed' && event.data.hook === 'outcome.proposed');
      expect(proposed).toHaveLength(failure.failed);
      if (failure.reason !== undefined) {
        expect(proposed[0]?.data).toMatchObject({ reason: failure.reason, on_error: 'ignore' });
      }
      expect(status.plugin_holds ?? []).toEqual([]);
      expect(result.stopReason).not.toBe('plugin_hold');

      // The retry runs with the plugin enabled and healthy.
      writeFileSync(path.join(workspace, '.migent', 'config.yaml'), CONFIG, 'utf8');
      const retry = new AgentToolRunner(registryOf({ fake: new ScriptedClient([COMPLETE]) }), 10);
      retry.pluginRegistry = registry(healthy());
      const resumed = await executeNamedWorkflow(
        workspace,
        { workflowId: 'wf', sessionId, resetRevisions: true, continueFailed: true, extensions: catalog },
        retry,
      );
      expect(resumed.stopReason).toBe(failure.frozenOff === true ? 'stage_failed' : 'completed');
      expect(readdirNames(path.join(sessionDir(workspace, sessionId), 'executions'))).toHaveLength(2);
    }, 30_000);
  });

  test('a killed continue turn resumes with its declared turn kind', async () => {
    const workspace = setup();
    const pidFile = path.join(workspace, 'pid');
    const entry = plugin(run(async (input) => (input.turn === 1
      ? { directive: 'continue', prompt: 'Again, please.', turn_kind: 'nudge' }
      : { directive: 'proceed' })));
    // The second provider turn hangs until the run is cancelled, as a killed process would.
    const client = new ScriptedClient([COMPLETE, COMPLETE]);
    const build = client.buildCommand.bind(client);
    let builds = 0;
    client.buildCommand = (input) => {
      builds += 1;
      if (builds !== 2) return build(input);
      client.calls.push({
        model: input.model, workspace: input.workspace, prompt: input.prompt, agentId: input.agentId,
        newAgentId: input.newAgentId, promptFile: input.promptFile, options: { ...input.options },
      });
      const code = `require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`;
      return { argv: [process.execPath, '-e', code] };
    };
    const runner = new AgentToolRunner(registryOf({ fake: client }), 10);
    runner.pluginRegistry = registry(entry);
    const timer = setInterval(() => {
      if (!existsSync(pidFile) || readFileSync(pidFile, 'utf8').trim() === '') return;
      clearInterval(timer);
      try {
        raiseCancellation(15);
      } catch {
        // The waiters were woken; the throw is for signal handlers.
      }
    }, 50);
    const first = await executeNamedWorkflow(workspace, { workflowId: 'wf', task: 'go', extensions: catalog }, runner)
      .finally(() => { clearInterval(timer); });
    expect(first.stopReason).toBe('cancelled');
    const saved = executionOf(workspace, first.sessionId);
    expect([saved.status, saved.turn_kind, saved.pending_turn]).toEqual(['cancelled', 'nudge', 2]);
    const resumed = await executeNamedWorkflow(
      workspace, { workflowId: 'wf', sessionId: first.sessionId, resetRevisions: true, extensions: catalog }, runner,
    );
    expect(resumed.stopReason).toBe('completed');
    expect(client.calls.at(-1)?.prompt).toContain('Nudge the handoff way.');
  }, 30_000);
});

function readdirNames(directory: string): string[] {
  return existsSync(directory) ? readdirSync(directory) : [];
}
