import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import type { BuildCommandInput, CommandSpec } from '@nodeint/migent-kernel';
import { pluginEntryIssues, registryManifests } from '@nodeint/migent-kernel';
import { createPluginRegistry } from '@nodeint/migent-plugins';
import { readParsedEvents, readPluginsInspection } from '@nodeint/migent-session';
import { afterEach, expect, test } from 'vitest';

import { AgentToolRunner, executeNamedWorkflow } from '../src/index.ts';
import { registryOf, ScriptedClient, tempDir } from './support.ts';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const TITLE_PROMPT = 'You write a short title';
type Mode = 'ok' | 'fail' | 'blank' | 'hang';

/** Serves title prompts with a process that prints a title, fails, prints nothing or hangs. */
class TitleClient extends ScriptedClient {
  public readonly titlePrompts: string[] = [];
  constructor(responses: string[], private readonly mode: Mode = 'ok') {
    super(responses);
  }

  override buildCommand(input: BuildCommandInput): CommandSpec {
    if (!input.prompt.startsWith(TITLE_PROMPT)) return super.buildCommand(input);
    this.titlePrompts.push(input.prompt);
    const codes: Record<Mode, string> = {
      ok: "process.stdout.write('title-answer:\"Fix the login bug\"\\nextra')",
      fail: "process.stdout.write('title-answer:x'); process.exit(3)",
      blank: "process.stdout.write('title-answer: \\n ')",
      hang: 'setInterval(() => {}, 1000);',
    };
    return { argv: [process.execPath, '-e', codes[this.mode]] };
  }

  override parseResponse(stdout: string): [string, string | null] {
    if (stdout.startsWith('title-answer:')) return [stdout.slice('title-answer:'.length), null];
    return super.parseResponse();
  }
}

const DONE = 'status: complete\n\ndone';
const WORKFLOW = 'schema_version: 8\nid: wf\nstages:\n  - id: one\n    role: developer\n';
const BASE = 'agents:\n  fake:\n    client: { type: fake }\n    model: m1\nroles:\n  developer:\n    agent: fake\n';
const DISABLED = 'plugins:\n  autotitle:\n    enabled: false\n    agent: fake\n';
const LOCAL_DISABLED = 'plugins:\n  autotitle:\n    enabled: false\n';
const ENABLED = 'plugins:\n  autotitle:\n    enabled: true\n    agent: fake\n';

function workspaceOf(plugins: string, local?: string): string {
  const root = tempDir('migent-autotitle-');
  roots.push(root);
  mkdirSync(path.join(root, '.migent', 'workflows'), { recursive: true });
  writeFileSync(path.join(root, '.migent', 'config.yaml'), `${BASE}${plugins}`, 'utf8');
  if (local !== undefined) writeFileSync(path.join(root, '.migent', 'config.local.yaml'), local, 'utf8');
  writeFileSync(path.join(root, '.migent', 'workflows', 'wf.yaml'), WORKFLOW, 'utf8');
  return root;
}

async function run(root: string, client: TitleClient, extra: Record<string, unknown> = { task: 'fix the login bug' }) {
  const runner = new AgentToolRunner(registryOf({ fake: client }), 10);
  runner.pluginRegistry = createPluginRegistry();
  return executeNamedWorkflow(root, { workflowId: 'wf', ...extra }, runner);
}

const sessionDirOf = (root: string): string => {
  const sessions = path.join(root, '.migent', 'sessions');
  return path.join(sessions, readdirSync(sessions)[0]!);
};
const titleOf = (root: string): Record<string, unknown> | null => {
  const file = path.join(sessionDirOf(root), 'title.json');
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown> : null;
};
const pluginEvents = (root: string) =>
  readParsedEvents(path.join(sessionDirOf(root), 'events.jsonl'))
    .filter((event) => event.event.startsWith('plugin.') && event.data.plugin === 'autotitle');
/** Ordered stage and execution events with stage, attempt, order and outcome; ids and timestamps are left out. */
const stageEvents = (root: string): unknown[] =>
  readParsedEvents(path.join(sessionDirOf(root), 'events.jsonl'))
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
const statusOf = (root: string): Record<string, unknown> =>
  JSON.parse(readFileSync(path.join(sessionDirOf(root), 'status.json'), 'utf8')) as Record<string, unknown>;
interface CallPaths { input_path: string | null; output_path: string | null }

test('a new run gets the generated title with a recorded call whose prompt file exists', async () => {
  const root = workspaceOf(ENABLED);
  const client = new TitleClient([DONE]);
  expect((await run(root, client)).code).toBe(0);
  expect(client.titlePrompts).toHaveLength(1);
  expect(titleOf(root)).toMatchObject({ title: 'Fix the login bug', source: 'generated' });
  const events = pluginEvents(root);
  expect(events.map((event) => event.event)).toEqual(['plugin.hook_invoked', 'plugin.decision']);
  expect(events[0]?.data.invocation_id).toBe(events[1]?.data.invocation_id);
  const calls = events[1]?.data.agent_calls as CallPaths[];
  expect(calls).toHaveLength(1);
  expect(existsSync(path.join(sessionDirOf(root), calls[0]!.input_path!))).toBe(true);
  expect(existsSync(path.join(sessionDirOf(root), calls[0]!.output_path!))).toBe(true);
});

test.each([
  ['no entry', '', undefined],
  ['disabled in shared config', DISABLED, undefined],
  ['enabled shared, disabled locally', ENABLED, LOCAL_DISABLED],
])('%s: no plugin event and no agent call', async (_name, plugins, local) => {
  const root = workspaceOf(plugins, local);
  const client = new TitleClient([DONE]);
  expect((await run(root, client)).code).toBe(0);
  expect(client.titlePrompts).toHaveLength(0);
  expect(pluginEvents(root)).toEqual([]);
  expect(titleOf(root)).toBeNull();
});

test.each<[Mode]>([['fail'], ['blank'], ['hang']])('a %s agent records plugin.failed and leaves the run unchanged', async (mode) => {
  const timeout = mode === 'hang' ? '    timeout_sec: 1\n' : '';
  const root = workspaceOf(`${ENABLED}${timeout}`);
  const baseline = workspaceOf('');
  const result = await run(root, new TitleClient([DONE], mode));
  const expected = await run(baseline, new TitleClient([DONE]));
  expect(result.code).toBe(expected.code);
  expect(stageEvents(root)).toEqual(stageEvents(baseline));
  expect(titleOf(root)).toBeNull();
  expect(statusOf(root).title).toBe(statusOf(baseline).title);
  expect(statusOf(root).status).toBe(statusOf(baseline).status);
  const events = pluginEvents(root);
  expect(events.map((event) => event.event)).toEqual(['plugin.hook_invoked', 'plugin.failed']);
  expect(events[0]?.data.invocation_id).toBe(events[1]?.data.invocation_id);
  const [, failed] = events;
  expect(failed?.data.reason).toBe(mode === 'hang' ? 'timeout' : 'error');
  const invocation = readPluginsInspection(sessionDirOf(root))?.invocations.find((item) => item.plugin === 'autotitle');
  expect(invocation).toMatchObject({
    hook: 'session.started', status: 'failed', failure: { reason: mode === 'hang' ? 'timeout' : 'error' }, agent_calls: 1,
  });
  const [call] = failed?.data.agent_calls as CallPaths[];
  expect(existsSync(path.join(sessionDirOf(root), call!.input_path!))).toBe(true);
  if (mode !== 'hang') expect(existsSync(path.join(sessionDirOf(root), call!.output_path!))).toBe(true);
}, 30_000);

const issuesOf = (entry: Record<string, unknown>) =>
  pluginEntryIssues({ plugins: { autotitle: entry }, manifests: registryManifests(createPluginRegistry()) });

test('the shared options are accepted and an unknown key is a configuration error', () => {
  const shared = { enabled: true, agent: 'fake', timeout_sec: 5, on_error: 'ignore', description: 'd', responsibilities: ['r'] };
  expect(issuesOf(shared)).toEqual([]);
  expect(issuesOf({ ...shared, timout_sec: 1 }).map((issue) => issue.message)).toEqual(['plugins.autotitle.timout_sec is not used by Migent.']);
});

test.each(['autotitle', 'summarizer'])('%s instructions must be a non-blank string', (id) => {
  const issuesFor = (instructions: unknown) => pluginEntryIssues({
    plugins: { [id]: { agent: 'fake', instructions } }, manifests: registryManifests(createPluginRegistry()),
  }).map((issue) => issue.path?.join('.'));
  expect(issuesFor('Write in French.')).toEqual([]);
  expect(issuesFor('  ')).toContain(`plugins.${id}.instructions`);
  expect(issuesFor(5)).toContain(`plugins.${id}.instructions`);
});
