import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import {
  isValid,
  type Plugin,
  PLUGIN_EVENTS,
  type PluginEventProposal,
  type PluginHandler,
  type PluginHook,
  type PluginRegistry,
  type TSchema,
} from '@nodeint/migent-contracts';
import { createPreparedSession, readParsedEvents, SessionStore, subscribeSessionEvents } from '@nodeint/migent-session';
import { afterEach, expect, test } from 'vitest';

import { AgentToolRunner, executeNamedWorkflow } from '../src/index.ts';
import { registryOf, ScriptedClient, tempDir } from './support.ts';

const schema = { type: 'object' } as unknown as TSchema;
const DONE = 'status: complete\n\ndone';
const ONE = 'schema_version: 2\nid: chain\nstages:\n  - id: a\n    role: developer\n';
const BASE = 'agents:\n  fake:\n    client: { type: fake }\n    model: m1\nroles:\n  developer:\n    agent: fake\n';
const DEMO_ENABLED = 'plugins:\n  demo:\n    enabled: true\n';

function titlePlugin(
  handlers: Partial<Record<PluginHook, PluginHandler>>,
  options: { declareTitle?: boolean; advisory?: boolean; id?: string } = {},
): Plugin {
  const { declareTitle = true, advisory = true, id = 'demo' } = options;
  return {
    manifest: {
      id, version: '1.0.0', apiVersion: { major: 1, minor: 5 }, advisory, configSchema: schema,
      uses: {
        operations: [], session: [], artifacts: [], agents: false, config: [],
        events: Object.keys(handlers) as PluginHook[],
        ...(declareTitle ? { title: true } : {}),
      },
    },
    activate: (_options, migent) => {
      for (const [hook, handler] of Object.entries(handlers)) migent.events.on(hook as PluginHook, handler);
    },
  };
}
const registryOfPlugins = (...plugins: Plugin[]): PluginRegistry => ({
  ids: () => plugins.map((entry) => entry.manifest.id),
  get: (id) => plugins.find((entry) => entry.manifest.id === id),
});
const propose = (...titles: string[]): PluginHandler => () =>
  Promise.resolve(titles.map((title): PluginEventProposal => ({ kind: 'title', title })));

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function workspace(pluginsSection = DEMO_ENABLED): string {
  const root = tempDir('migent-plugin-title-');
  roots.push(root);
  mkdirSync(path.join(root, '.migent', 'workflows'), { recursive: true });
  writeFileSync(path.join(root, '.migent', 'config.yaml'), `${BASE}${pluginsSection}`, 'utf8');
  writeFileSync(path.join(root, '.migent', 'workflows', 'chain.yaml'), ONE, 'utf8');
  return root;
}
const directoryOf = (root: string, id: string): string => path.join(root, '.migent', 'sessions', id);
const eventsOf = (root: string, id: string) => readParsedEvents(path.join(directoryOf(root, id), 'events.jsonl'));
const titleFile = (root: string, id: string): string => path.join(directoryOf(root, id), 'title.json');
const readJson = (file: string) => JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
const titleOf = (root: string, id: string) => readJson(titleFile(root, id));

interface RunOptions { root?: string; sessionId?: string; startPrepared?: boolean }

async function run(plugins: Plugin[], options: RunOptions = {}) {
  const root = options.root ?? workspace();
  const runner = new AgentToolRunner(registryOf({ fake: new ScriptedClient([DONE, DONE]) }), 10);
  runner.pluginRegistry = registryOfPlugins(...plugins);
  const request = options.sessionId === undefined
    ? { task: 'go' }
    : { sessionId: options.sessionId, startPrepared: options.startPrepared === true };
  const result = await executeNamedWorkflow(root, { workflowId: 'chain', ...request }, runner);
  return { root, result };
}

/** The decision for the session, when it is delivered: `status.json` is already written by then. */
async function runCapturingStatusAtDecision(plugins: Plugin[]) {
  const seen: { title: unknown }[] = [];
  const root = workspace();
  const unsubscribe = subscribeSessionEvents((sessionId, record) => {
    if (record.event === 'plugin.decision') seen.push({ title: readJson(path.join(directoryOf(root, sessionId), 'status.json')).title });
  });
  try {
    const { result } = await run(plugins, { root });
    return { root, result, seen };
  } finally {
    unsubscribe();
  }
}

test('an applied title is recorded with a summary and is in status.json when the decision is delivered', async () => {
  const { root, result, seen } = await runCapturingStatusAtDecision([titlePlugin({ 'session.started': propose('Fix login') })]);
  const decision = eventsOf(root, result.sessionId).find((event) => event.event === 'plugin.decision');
  expect(decision?.data.proposed).toEqual([{ kind: 'title', title: 'Fix login' }]);
  expect(decision?.data.results).toEqual([{ kind: 'title', status: 'applied' }]);
  expect(decision?.raw.summary).toBe('title: Fix login');
  expect(titleOf(root, result.sessionId)).toMatchObject({ title: 'Fix login', source: 'generated', plugin: 'demo' });
  expect(seen).toEqual([{ title: 'Fix login' }]);
});

test('a padded title is stored trimmed, the summary shows the stored title, and the decision keeps the raw proposal', async () => {
  const { root, result } = await run([titlePlugin({ 'session.started': propose('  Fix login  ') })]);
  const decision = eventsOf(root, result.sessionId).find((event) => event.event === 'plugin.decision');
  expect(titleOf(root, result.sessionId).title).toBe('Fix login');
  expect(decision?.data.proposed).toEqual([{ kind: 'title', title: '  Fix login  ' }]);
  expect(decision?.raw.summary).toBe('title: Fix login');
});

test.each([
  ['from a hook other than session.started', { 'session.stopped': propose('Late') }, true],
  ['without uses.title', { 'session.started': propose('No claim') }, false],
  ['twice in one invocation', { 'session.started': propose('One', 'Two') }, true],
  ['with a trailing line break', { 'session.started': propose('One\n') }, true],
  ['blank', { 'session.started': propose('   ') }, true],
] as const)('a title proposed %s is invalid_intent and writes nothing', async (_name, handlers, declareTitle) => {
  const { root, result } = await run([titlePlugin(handlers, { declareTitle })]);
  const failed = eventsOf(root, result.sessionId).filter((event) => event.event === 'plugin.failed');
  expect(failed.map((event) => event.data.reason)).toEqual(['invalid_intent']);
  expect(() => readFileSync(titleFile(root, result.sessionId))).toThrow();
});

test('a prepared session keeps its explicit title and records rejected explicit_title', async () => {
  const root = workspace();
  const sessionId = createPreparedSession(root, { title: 'Explicit', workflowId: 'chain' });
  writeFileSync(path.join(directoryOf(root, sessionId), 'task.md'), 'Do it.\n', 'utf8');
  await run([titlePlugin({ 'session.started': propose('Generated') })], { root, sessionId, startPrepared: true });
  const decision = eventsOf(root, sessionId).find((event) => event.event === 'plugin.decision');
  expect(decision?.data.results).toEqual([{ kind: 'title', status: 'rejected', reason: 'explicit_title' }]);
  expect(decision?.raw.summary).toBeUndefined();
  expect(() => readFileSync(titleFile(root, sessionId))).toThrow();
});

test('an untitled prepared session receives the task.md text and takes the generated title', async () => {
  const root = workspace();
  const sessionId = createPreparedSession(root, { title: null, workflowId: 'chain' });
  writeFileSync(path.join(directoryOf(root, sessionId), 'task.md'), '\n  Do it.\n', 'utf8');
  const seen: unknown[] = [];
  const handler: PluginHandler = (input) => {
    seen.push(input.session.task);
    return Promise.resolve([{ kind: 'title', title: 'Generated' }]);
  };
  await run([titlePlugin({ 'session.started': handler })], { root, sessionId, startPrepared: true });
  expect(seen).toEqual(['Do it.']);
  expect(titleOf(root, sessionId)).toMatchObject({ title: 'Generated', source: 'generated', history: [] });
});

test('the task excerpt is captured when session.started is queued, not when a handler builds its input', async () => {
  const root = workspace('plugins:\n  other:\n    enabled: true\n  demo:\n    enabled: true\n');
  const sessionId = createPreparedSession(root, { title: null, workflowId: 'chain' });
  const taskPath = path.join(directoryOf(root, sessionId), 'task.md');
  writeFileSync(taskPath, 'Original.\n', 'utf8');
  const seen: unknown[] = [];
  // 'other' is first in the chain and rewrites task.md before 'demo' gets its input for the same trigger.
  const rewrite: PluginHandler = () => {
    writeFileSync(taskPath, 'Rewritten.\n', 'utf8');
    return Promise.resolve([{ kind: 'none' }]);
  };
  const observe: PluginHandler = (input) => {
    seen.push(input.session.task);
    return Promise.resolve([{ kind: 'none' }]);
  };
  const plugins = [
    titlePlugin({ 'session.started': rewrite }, { id: 'other', declareTitle: false }),
    titlePlugin({ 'session.started': observe }),
  ];
  await run(plugins, { root, sessionId, startPrepared: true });
  expect(readFileSync(taskPath, 'utf8')).toBe('Rewritten.\n');
  expect(seen).toEqual(['Original.']);
});

test('a title already generated for the session is rejected as already_generated and kept', async () => {
  const root = workspace();
  const handler: PluginHandler = (input) => {
    new SessionStore(root).applyGeneratedTitle(input.session.id, 'First', { plugin: 'other', invocationId: 'earlier' });
    return Promise.resolve([{ kind: 'title', title: 'Second' }]);
  };
  const { result } = await run([titlePlugin({ 'session.started': handler })], { root });
  const decision = eventsOf(root, result.sessionId).find((event) => event.event === 'plugin.decision');
  expect(decision?.data.results).toEqual([{ kind: 'title', status: 'rejected', reason: 'already_generated' }]);
  expect(decision?.raw.summary).toBeUndefined();
  expect(titleOf(root, result.sessionId)).toMatchObject({ title: 'First', source: 'generated', plugin: 'other' });
});

test('a rename made while the handler waits on a gate stays and the proposal is rejected as user_title', async () => {
  const root = workspace();
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started: (id: string) => void = () => undefined;
  const sessionStarted = new Promise<string>((resolve) => {
    started = resolve;
  });
  const handler: PluginHandler = async (input) => {
    started(input.session.id);
    await gate;
    return [{ kind: 'title', title: 'Generated' }];
  };
  const pending = run([titlePlugin({ 'session.started': handler })], { root });
  new SessionStore(root).rename(await sessionStarted, 'Renamed');
  release();
  const { result } = await pending;
  const decision = eventsOf(root, result.sessionId).find((event) => event.event === 'plugin.decision');
  expect(decision?.data.results).toEqual([{ kind: 'title', status: 'rejected', reason: 'user_title' }]);
  expect(decision?.raw.summary).toBeUndefined();
  expect(titleOf(root, result.sessionId)).toMatchObject({ title: 'Renamed', source: 'user' });
});

/** The ordered stage and execution events with attempts and outcomes, ids and timestamps left out. */
function dispatchOf(root: string, id: string): unknown[] {
  return eventsOf(root, id)
    .filter((event) => event.event.startsWith('stage.') || event.event.startsWith('execution.'))
    .map((event) => ({
      event: event.event,
      stage: event.stageId,
      attempt: event.data.stage_attempt ?? null,
      order: event.data.execution_order ?? null,
      outcome: event.data.outcome ?? null,
      failure: event.data.failure_reason ?? null,
      sessionStatus: event.data.session_status ?? null,
    }));
}

const finalStatus = (root: string, id: string) => readJson(path.join(directoryOf(root, id), 'status.json')).status;

/** A directory at `title.json` makes the atomic write fail at the filesystem, whatever the plugin does. */
function blockTitleFile(root: string): PluginHandler {
  return (input) => {
    mkdirSync(titleFile(root, input.session.id), { recursive: true });
    return Promise.resolve([{ kind: 'title', title: 'Fix login' }]);
  };
}

test.each([
  ['advisory', { advisory: true }, ''],
  ['stop policy', { advisory: false }, '    on_error: stop\n'],
  ['fail policy', { advisory: false }, '    on_error: fail\n'],
] as const)('a title write that fails for a %s plugin records an ignored plugin.failed and leaves the run unchanged', async (_name, options, onError) => {
  const baseline = await run([], { root: workspace('') });
  const root = workspace(`${DEMO_ENABLED}${onError}`);
  const { result } = await run([titlePlugin({ 'session.started': blockTitleFile(root) }, options)], { root });
  const events = eventsOf(root, result.sessionId);
  const failed = events.filter((event) => event.event === 'plugin.failed');
  expect(failed.map((event) => [event.data.reason, event.data.on_error])).toEqual([['error', 'ignore']]);
  expect(events.some((event) => event.event === 'plugin.decision')).toBe(false);
  expect(events.some((event) => event.event === 'session.active' && event.data.from === 'plugin_hold')).toBe(false);
  expect(result.code).toBe(baseline.result.code);
  expect(dispatchOf(root, result.sessionId)).toEqual(dispatchOf(baseline.root, baseline.result.sessionId));
  expect(finalStatus(root, result.sessionId)).toBe(finalStatus(baseline.root, baseline.result.sessionId));
});

test('applied, rejected and failed title events all validate against the persisted schema', async () => {
  const rejectedRoot = workspace();
  const rename: PluginHandler = (input) => {
    new SessionStore(rejectedRoot).rename(input.session.id, 'Mine');
    return Promise.resolve([{ kind: 'title', title: 'Generated' }]);
  };
  const failedRoot = workspace();
  const runs = [
    await run([titlePlugin({ 'session.started': propose('Fix login') })]),
    await run([titlePlugin({ 'session.started': rename })], { root: rejectedRoot }),
    await run([titlePlugin({ 'session.started': blockTitleFile(failedRoot) })], { root: failedRoot }),
  ];
  const kinds = new Set<string>();
  for (const { root, result } of runs) {
    for (const event of eventsOf(root, result.sessionId).filter((entry) => entry.event.startsWith('plugin.'))) {
      kinds.add(`${event.event}:${JSON.stringify(event.data.results ?? event.data.reason)}`);
      expect(isValid(PLUGIN_EVENTS[event.event as keyof typeof PLUGIN_EVENTS], event.raw), event.event).toBe(true);
    }
  }
  expect([...kinds]).toEqual(expect.arrayContaining([
    'plugin.decision:[{"kind":"title","status":"applied"}]',
    'plugin.decision:[{"kind":"title","status":"rejected","reason":"user_title"}]',
    'plugin.failed:"error"',
  ]));
});
