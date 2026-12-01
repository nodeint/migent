import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { AgentToolRunner } from '@nodeint/migent-engine';
import type { BuildCommandInput, CommandSpec } from '@nodeint/migent-kernel';
import { createPluginRegistry } from '@nodeint/migent-plugins';
import { createPreparedSession, readParsedEvents, SessionStore } from '@nodeint/migent-session';
import { afterEach, expect, test } from 'vitest';

import { cliHooks } from '../src/hooks.ts';
import { main } from '../src/index.ts';
import { cleanWorkspaces, workspaces } from './complete-fixtures.ts';
import { capture, FAKE_FLOW_CONFIG, registryOf, ScriptedClient, writeFakeWorkflowWorkspace } from './support.ts';

afterEach(() => {
  cliHooks.runner = null;
  cleanWorkspaces();
});

const TITLE_PROMPT = 'You write a short title';
const WORKFLOW = 'schema_version: 8\nid: wf\nstages:\n  - { id: one, role: planner }\n';
const OK = 'status: complete\n\nDone';
const ENABLED = 'plugins:\n  autotitle:\n    enabled: true\n    agent: fake-model\n';

/** Answers title prompts from a child process that waits for `gate` when one is given. */
class TitleClient extends ScriptedClient {
  public readonly titlePrompts: string[] = [];
  constructor(responses: string[], private readonly gate: string | null = null) {
    super(responses);
  }

  protected override buildCommand(input: BuildCommandInput): CommandSpec {
    if (!input.prompt.startsWith(TITLE_PROMPT)) return super.buildCommand(input);
    this.titlePrompts.push(input.prompt);
    const answer = "process.stdout.write('title-answer:Fix the login bug')";
    if (this.gate === null) return { argv: [process.execPath, '-e', answer] };
    const wait = `const t=setInterval(()=>{if(require('fs').existsSync(${JSON.stringify(this.gate)})){clearInterval(t);${answer}}},20)`;
    return { argv: [process.execPath, '-e', wait] };
  }

  protected override parseResponse(stdout: string, lastMessageFile: string): [string, string | null] {
    if (stdout.startsWith('title-answer:')) return [stdout.slice('title-answer:'.length), null];
    return super.parseResponse(stdout, lastMessageFile);
  }
}

function setup(client: TitleClient, plugins = ENABLED): string {
  const root = writeFakeWorkflowWorkspace({ wf: WORKFLOW });
  workspaces.push(root);
  writeFileSync(path.join(root, '.migent', 'config.yaml'), `${FAKE_FLOW_CONFIG}${plugins}`, 'utf8');
  const runner = new AgentToolRunner(registryOf({ fake: client }), 10);
  runner.pluginRegistry = createPluginRegistry();
  cliHooks.runner = runner;
  return root;
}

const sessionIds = (root: string): string[] => readdirSync(path.join(root, '.migent', 'sessions')).filter((name) => !name.startsWith('.'));
const jsonOf = async (root: string, ...args: string[]) =>
  JSON.parse((await capture(() => main([...args, '--json'], root))).stdout) as Record<string, unknown>;
const listOf = async (root: string) =>
  JSON.parse((await capture(() => main(['session', 'list', '--json'], root))).stdout) as Record<string, unknown>[];
const titleRecord = (root: string, id: string): Record<string, unknown> =>
  JSON.parse(readFileSync(path.join(root, '.migent', 'sessions', id, 'title.json'), 'utf8')) as Record<string, unknown>;

test.each([
  ['workflow run', ['session', 'run', '--workflow', 'wf', '--task', 'fix the login bug']],
  ['role session', ['session', 'run', '--role', 'planner', '--task', 'fix the login bug', '--prompt', 'go']],
])('a %s gets the generated title in title.json, session list and session show', async (_name, args) => {
  const client = new TitleClient([OK]);
  const root = setup(client);
  expect((await capture(() => main(args, root))).value).toBe(0);
  const [id] = sessionIds(root);
  expect(client.titlePrompts).toHaveLength(1);
  expect(titleRecord(root, id!)).toMatchObject({ title: 'Fix the login bug', source: 'generated', plugin: 'autotitle' });
  expect((await listOf(root)).find((row) => row.session === id)?.title).toBe('Fix the login bug');
  const shown = await jsonOf(root, 'session', 'show', id!);
  expect(shown.title).toBe('Fix the login bug');
  expect(shown.plugins).toMatchObject({
    active: expect.arrayContaining([expect.objectContaining({ id: 'autotitle', enabled: true, advisory: true })]),
    invocations: expect.arrayContaining([expect.objectContaining({
      plugin: 'autotitle', hook: 'session.started', status: 'succeeded', results: [expect.objectContaining({ kind: 'title', status: 'applied' })],
    })]),
  });
  const text = await capture(() => main(['session', 'show', id!], root));
  expect(text.stdout).toContain('Fix the login bug');
  expect(text.stdout).toContain('plugin  autotitle session.started · succeeded');
});

test('an activated prepared session keeps its title and makes no agent call', async () => {
  const client = new TitleClient([OK]);
  const root = setup(client);
  const id = createPreparedSession(root, { title: 'Explicit', workflowId: 'wf' });
  writeFileSync(path.join(root, '.migent', 'sessions', id, 'task.md'), 'do the task', 'utf8');
  expect((await capture(() => main(['session', 'run', '--workflow', 'wf', '--session', id], root))).value).toBe(0);
  const events = readParsedEvents(path.join(root, '.migent', 'sessions', id, 'events.jsonl')).map((event) => event.event);
  expect(events).toContain('session.activated');
  expect(events).toContain('session.completed');
  expect(client.titlePrompts).toHaveLength(0);
  expect((await jsonOf(root, 'session', 'show', id)).title).toBe('Explicit');
  expect(existsSync(path.join(root, '.migent', 'sessions', id, 'title.json'))).toBe(false);
});

test('session prepare without a title records none and the list shows the session id', async () => {
  const root = setup(new TitleClient([OK]));
  const prepared = await capture(() => main(['session', 'prepare', '--workflow', 'wf'], root));
  expect(prepared.value).toBe(0);
  const body = JSON.parse(prepared.stdout) as { session_id: string; title: unknown };
  const id = body.session_id;
  expect(body.title).toBeNull();
  const directory = path.join(root, '.migent', 'sessions', id);
  expect(readFileSync(path.join(directory, 'manifest.yaml'), 'utf8')).not.toContain('title:');
  const created = readParsedEvents(path.join(directory, 'events.jsonl')).find((event) => event.event === 'session.created');
  expect(created?.data).not.toHaveProperty('title');
  expect((await listOf(root)).find((row) => row.session === id)?.title).toBe(id);
});

test('an untitled prepared session gets a generated title from the task.md text', async () => {
  const client = new TitleClient([OK]);
  const root = setup(client);
  const id = createPreparedSession(root, { title: null, workflowId: 'wf' });
  writeFileSync(path.join(root, '.migent', 'sessions', id, 'task.md'), '\n\n  fix the login bug\nwith details', 'utf8');
  expect((await capture(() => main(['session', 'run', '--workflow', 'wf', '--session', id], root))).value).toBe(0);
  expect(client.titlePrompts).toHaveLength(1);
  expect(client.titlePrompts[0]).toContain('with details');
  expect(titleRecord(root, id)).toMatchObject({ title: 'Fix the login bug', source: 'generated', plugin: 'autotitle', history: [] });
});

test('an empty prepare title is still a configuration error', async () => {
  const root = setup(new TitleClient([OK]));
  expect((await capture(() => main(['session', 'prepare', '', '--workflow', 'wf'], root))).value).toBe(2);
});

test('a rename while the title agent is paused survives and the proposal is rejected as user_title', async () => {
  const root = writeFakeWorkflowWorkspace({ wf: WORKFLOW });
  workspaces.push(root);
  const gate = path.join(root, 'gate');
  const client = new TitleClient([OK], gate);
  writeFileSync(path.join(root, '.migent', 'config.yaml'), `${FAKE_FLOW_CONFIG}${ENABLED}`, 'utf8');
  const runner = new AgentToolRunner(registryOf({ fake: client }), 10);
  runner.pluginRegistry = createPluginRegistry();
  cliHooks.runner = runner;
  const pending = capture(() => main(['session', 'run', '--workflow', 'wf', '--task', 'fix the login bug'], root));
  await expect.poll(() => client.titlePrompts.length).toBe(1);
  const [id] = sessionIds(root);
  new SessionStore(root).rename(id!, 'Mine');
  writeFileSync(gate, '', 'utf8');
  expect((await pending).value).toBe(0);
  expect(titleRecord(root, id!)).toMatchObject({ title: 'Mine', source: 'user' });
  const decision = readParsedEvents(path.join(root, '.migent', 'sessions', id!, 'events.jsonl'))
    .find((event) => event.event === 'plugin.decision' && event.data.plugin === 'autotitle');
  expect(decision?.data.results).toEqual([{ kind: 'title', status: 'rejected', reason: 'user_title' }]);
}, 30_000);
