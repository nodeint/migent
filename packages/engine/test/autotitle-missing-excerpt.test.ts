import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { createPluginRegistry } from '@nodeint/migent-plugins';
import { createPreparedSession, readParsedEvents } from '@nodeint/migent-session';
import { afterEach, expect, test, vi } from 'vitest';

/** Only the excerpt read returns null; the task file itself stays valid for activation and the first dispatch. */
vi.mock('@nodeint/migent-session', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@nodeint/migent-session')>()),
  readTaskExcerpt: (): null => null,
}));

import { AgentToolRunner, executeNamedWorkflow } from '../src/index.ts';
import { registryOf, ScriptedClient, tempDir } from './support.ts';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const WORKFLOW = 'schema_version: 8\nid: wf\nstages:\n  - id: one\n    role: developer\n';
const CONFIG = 'agents:\n  fake:\n    client: { type: fake }\n    model: m1\nroles:\n  developer:\n    agent: fake\n' +
  'plugins:\n  autotitle:\n    enabled: true\n    agent: fake\n';

test('an untitled prepared session with no task excerpt records advisory plugin.failed and the run completes', async () => {
  const root = tempDir('migent-autotitle-excerpt-');
  roots.push(root);
  mkdirSync(path.join(root, '.migent', 'workflows'), { recursive: true });
  writeFileSync(path.join(root, '.migent', 'config.yaml'), CONFIG, 'utf8');
  writeFileSync(path.join(root, '.migent', 'workflows', 'wf.yaml'), WORKFLOW, 'utf8');
  const sessionId = createPreparedSession(root, { title: null, workflowId: 'wf' });
  const directory = path.join(root, '.migent', 'sessions', sessionId);
  writeFileSync(path.join(directory, 'task.md'), 'Do it.\n', 'utf8');
  const client = new ScriptedClient(['status: complete\n\ndone']);
  const runner = new AgentToolRunner(registryOf({ fake: client }), 10);
  runner.pluginRegistry = createPluginRegistry();
  const result = await executeNamedWorkflow(root, { workflowId: 'wf', sessionId, startPrepared: true }, runner);
  expect(result.code).toBe(0);
  const failed = readParsedEvents(path.join(directory, 'events.jsonl')).filter((event) => event.event === 'plugin.failed');
  expect(failed).toHaveLength(1);
  expect(failed[0]?.data).toMatchObject({ plugin: 'autotitle', hook: 'session.started', reason: 'error' });
  expect(JSON.stringify(failed[0]?.data)).toContain('No task text to title.');
});
