import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import type { ExtensionCatalog, Plugin, PluginRegistry, TObject, TSchema } from '@nodeint/migent-contracts';
import { createPreparedSession, SessionStore } from '@nodeint/migent-session';
import { afterEach, expect, test } from 'vitest';
import { parse, stringify } from 'yaml';

import { type ExecuteRequest, HeldSession, openExecuteSession } from '../src/execute-session.ts';
import { FakeClient, registryOf, tempDir } from './support.ts';

const roots: string[] = [];
const helds: HeldSession[] = [];
afterEach(() => {
  for (const held of helds.splice(0)) held.lock?.release();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const clients = registryOf({ fake: new FakeClient('fake', 'fake') });

const gateStage = {
  type: 'object',
  properties: { gate: { type: 'string' }, gate_note: { type: 'string' } },
} as unknown as TObject;

/** A test entry whose rule needs `gate_note` to come with `gate`. It also enforces its keys. */
const catalogAt = (version: number): ExtensionCatalog => [{
  plugin: 'gate',
  version,
  fields: { stage: gateStage },
  enforced: true,
  rules: (view) => view.stages
    .filter((stage) => stage.keys.gate_note?.state === 'valid' && stage.keys.gate?.state !== 'valid')
    .map((stage) => ({ message: `stages.${stage.id}.gate_note requires gate.`, path: ['stages', stage.index, 'gate_note'] })),
}];

const gatePlugin = (): Plugin => ({
  manifest: {
    id: 'gate',
    version: '1.0.0',
    apiVersion: { major: 1, minor: 0 },
    advisory: false,
    configSchema: { type: 'object' } as unknown as TSchema,
    uses: { operations: [], events: [], session: [], artifacts: [], agents: false, config: [] },
  },
  activate: () => undefined,
});
const registryOfPlugins = (...plugins: Plugin[]): PluginRegistry => ({
  ids: () => plugins.map((entry) => entry.manifest.id),
  get: (id) => plugins.find((entry) => entry.manifest.id === id),
});

const BASE = 'agents:\n  fake:\n    client: { type: fake }\n    model: m1\nroles:\n  developer:\n    agent: fake\n';
const ENABLED = 'plugins:\n  gate:\n    enabled: true\n';
const DISABLED = 'plugins:\n  gate:\n    enabled: false\n';
const WORKFLOW = 'schema_version: 8\nid: wf\nstages:\n  - id: one\n    role: developer\n';
const GATED = `${WORKFLOW}    gate: x\n    gate_note: y\n`;

function workspaceWith(options: { plugins: string; workflow: string }): string {
  const workspace = tempDir('migent-catalog-entry-');
  roots.push(workspace);
  mkdirSync(path.join(workspace, '.migent', 'workflows'), { recursive: true });
  writeFileSync(path.join(workspace, '.migent', 'config.yaml'), BASE + options.plugins, 'utf8');
  writeFileSync(path.join(workspace, '.migent', 'workflows', 'wf.yaml'), options.workflow, 'utf8');
  return workspace;
}

async function open(workspace: string, request: ExecuteRequest, registry = registryOfPlugins(gatePlugin())) {
  const held = new HeldSession();
  helds.push(held);
  const store = new SessionStore(workspace);
  return openExecuteSession(workspace, request, { held, registry: clients, store, pluginRegistry: registry });
}

const freezeFile = (workspace: string, id: string): string =>
  path.join(workspace, '.migent', 'sessions', id, 'workflow.frozen.yaml');

test('creation parses the workflow with the request catalog and enforces its keys', async () => {
  const on = workspaceWith({ plugins: ENABLED, workflow: GATED });
  const opened = await open(on, { workflowId: 'wf', task: 'task', extensions: catalogAt(1) });
  expect(opened.kind).toBe('ready');
  const off = workspaceWith({ plugins: DISABLED, workflow: GATED });
  await expect(open(off, { workflowId: 'wf', task: 'task', extensions: catalogAt(1) })).rejects.toMatchObject({
    code: 'extension-plugin-disabled',
  });
});

test('a prepared activation parses and freezes with the request catalog', async () => {
  const workspace = workspaceWith({ plugins: ENABLED, workflow: GATED });
  const sessionId = createPreparedSession(workspace, { title: 'prepared', workflowId: 'wf', extensions: catalogAt(1) });
  writeFileSync(path.join(workspace, '.migent', 'sessions', sessionId, 'task.md'), 'Do it.\n', 'utf8');
  const opened = await open(workspace, { sessionId, startPrepared: true, extensions: catalogAt(1) });
  expect(opened.kind).toBe('ready');
  expect(readFileSync(freezeFile(workspace, sessionId), 'utf8')).toContain('gate_note');
});

test('a refresh parses the live workflow with the request catalog and refuses a disabled enforced plugin', async () => {
  const workspace = workspaceWith({ plugins: ENABLED, workflow: WORKFLOW });
  const created = await open(workspace, { workflowId: 'wf', task: 'task', extensions: catalogAt(1) });
  if (created.kind !== 'ready') throw new Error('expected ready');
  helds[0]?.lock?.release();
  writeFileSync(path.join(workspace, '.migent', 'workflows', 'wf.yaml'), GATED, 'utf8');
  const refresh = { sessionId: created.sessionId, refreshWorkflow: true, extensions: catalogAt(1) };
  const refreshed = await open(workspace, refresh);
  expect(refreshed.kind).toBe('ready');
  expect(readFileSync(freezeFile(workspace, created.sessionId), 'utf8')).toContain('gate_note');
  helds[1]?.lock?.release();
  writeFileSync(path.join(workspace, '.migent', 'config.yaml'), BASE + DISABLED, 'utf8');
  const before = readFileSync(freezeFile(workspace, created.sessionId), 'utf8');
  await expect(open(workspace, refresh)).rejects.toMatchObject({ code: 'extension-plugin-disabled' });
  expect(readFileSync(freezeFile(workspace, created.sessionId), 'utf8')).toBe(before);
});

/** Breaks the rule inside the frozen body: the stage keeps `gate_note` and loses `gate`. */
function breakRule(workspace: string, sessionId: string): void {
  const file = freezeFile(workspace, sessionId);
  const body = parse(readFileSync(file, 'utf8')) as { workflow: { stages: Record<string, unknown>[] } };
  delete body.workflow.stages[0]?.gate;
  writeFileSync(file, stringify(body));
}

test('a resume reads the freeze with the request catalog: a matched version runs the rules', async () => {
  const workspace = workspaceWith({ plugins: ENABLED, workflow: GATED });
  const created = await open(workspace, { workflowId: 'wf', task: 'task', extensions: catalogAt(1) });
  if (created.kind !== 'ready') throw new Error('expected ready');
  helds[0]?.lock?.release();
  breakRule(workspace, created.sessionId);
  await expect(open(workspace, { sessionId: created.sessionId, extensions: catalogAt(1) })).rejects.toThrow(
    /corrupt.*stages\.a?.*gate_note requires gate|corrupt.*gate_note requires gate/s,
  );
});

test('a resume with a different extension version is refused by the version gate, not read as corrupt', async () => {
  const workspace = workspaceWith({ plugins: ENABLED, workflow: GATED });
  const created = await open(workspace, { workflowId: 'wf', task: 'task', extensions: catalogAt(1) });
  if (created.kind !== 'ready') throw new Error('expected ready');
  helds[0]?.lock?.release();
  breakRule(workspace, created.sessionId);
  await expect(open(workspace, { sessionId: created.sessionId, extensions: catalogAt(2) })).rejects.toMatchObject({
    code: 'extension-version-changed',
  });
});
