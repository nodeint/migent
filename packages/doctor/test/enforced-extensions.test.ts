import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import type { ExtensionCatalog, Plugin, PluginRegistry, TObject, TSchema } from '@nodeint/migent-contracts';
import { createWorkflowSession, selectSessionWorkflow } from '@nodeint/migent-session';
import { afterEach, expect, test } from 'vitest';

import { diagnose, diagnoseSession } from '../src/index.ts';
import { defaultClients, tempDir, whichFound } from './support.ts';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const guardStage = { type: 'object', properties: { guarded: { type: ['string', 'null'] } } } as unknown as TObject;
const catalog: ExtensionCatalog = [{ plugin: 'guard', version: 1, fields: { stage: guardStage }, enforced: true }];
const guardPlugin = (): Plugin => ({
  manifest: {
    id: 'guard',
    version: '1.0.0',
    apiVersion: { major: 1, minor: 0 },
    advisory: false,
    configSchema: { type: 'object' } as unknown as TSchema,
    uses: { operations: [], events: [], session: [], artifacts: [], agents: false, config: [] },
  },
  activate: () => undefined,
});
const registryWith = (...plugins: Plugin[]): PluginRegistry => ({
  ids: () => plugins.map((entry) => entry.manifest.id),
  get: (id) => plugins.find((entry) => entry.manifest.id === id),
});

const CONFIG = [
  'agents:', '  grok:', '    client: { type: grok }', '    model: grok-4.6',
  'roles:', '  developer:', '    agent: grok', '',
].join('\n');
const workflowText = (extra: string): string =>
  `schema_version: 8\nid: wf\nstages:\n  - id: one\n    role: developer\n${extra}`;

function workspaceWith(options: { plugins: string; stageKey: string }): string {
  const workspace = tempDir('migent-doctor-enforced-');
  roots.push(workspace);
  mkdirSync(path.join(workspace, '.migent', 'workflows'), { recursive: true });
  writeFileSync(path.join(workspace, '.migent', 'config.yaml'), CONFIG + options.plugins, 'utf8');
  writeFileSync(path.join(workspace, '.migent', 'workflows', 'wf.yaml'), workflowText(options.stageKey), 'utf8');
  return workspace;
}

const options = (plugins: PluginRegistry) => ({
  clients: defaultClients(),
  which: whichFound(new Set(['grok'])),
  plugins,
  extensions: catalog,
});

const sessionProblems = (workspace: string, plugins: PluginRegistry): string => {
  const sessionId = createWorkflowSession(workspace, 'wf', { task: 'task', extensions: [{ ...catalog[0]!, enforced: undefined }] });
  const diagnosis = diagnoseSession(workspace, selectSessionWorkflow(workspace, sessionId), options(plugins));
  return diagnosis.checks.flatMap((check) => check.problems).join('\n');
};

test('the session check refuses a set enforced key while the plugin is unregistered, with no plugins section', () => {
  const workspace = workspaceWith({ plugins: '', stageKey: '    guarded: x\n' });
  expect(sessionProblems(workspace, registryWith())).toMatch(/stages\.one\.guarded needs plugin "guard"/);
});

test('the session check accepts a null enforced key while the plugin is unregistered', () => {
  const workspace = workspaceWith({ plugins: '', stageKey: '    guarded: null\n' });
  expect(sessionProblems(workspace, registryWith())).toBe('');
});

test('the workspace check refuses a set enforced key while the plugin is disabled', () => {
  const workspace = workspaceWith({ plugins: 'plugins:\n  guard:\n    enabled: false\n', stageKey: '    guarded: x\n' });
  const [, workflows] = diagnose(workspace, options(registryWith(guardPlugin())));
  expect(workflows.ok).toBe(false);
  expect(workflows.problems.join('\n')).toMatch(/wf: stages\.one\.guarded needs plugin "guard"/);
});

test('the workspace check accepts a null key, and a set key with the plugin enabled', () => {
  const nullKey = workspaceWith({ plugins: 'plugins:\n  guard:\n    enabled: false\n', stageKey: '    guarded: null\n' });
  expect(diagnose(nullKey, options(registryWith(guardPlugin())))[1].problems.join('\n')).not.toMatch(/needs plugin/);
  const enabled = workspaceWith({ plugins: 'plugins:\n  guard: {}\n', stageKey: '    guarded: x\n' });
  expect(diagnose(enabled, options(registryWith(guardPlugin())))[1].problems.join('\n')).not.toMatch(/needs plugin/);
});

const sessionIn = (workspace: string, plugins: PluginRegistry): string => createWorkflowSession(workspace, 'wf', {
  task: 'task',
  resolveClient: defaultClients(),
  plugins: {
    classify: (id) => (plugins.get(id)?.manifest.advisory === true ? 'live' : 'frozen'),
    snapshot: () => [],
  },
  extensions: catalog,
});

const rewriteConfig = (workspace: string, plugins: string): void => {
  writeFileSync(path.join(workspace, '.migent', 'config.yaml'), CONFIG + plugins, 'utf8');
};

const frozenProblems = (workspace: string, sessionId: string, plugins: PluginRegistry): string => {
  const diagnosis = diagnoseSession(workspace, selectSessionWorkflow(workspace, sessionId), options(plugins));
  return diagnosis.checks.flatMap((check) => check.problems).join('\n');
};

test('a frozen session checks its frozen plugin settings, not the live ones it was frozen without', () => {
  const workspace = workspaceWith({ plugins: 'plugins:\n  guard: {}\n', stageKey: '    guarded: x\n' });
  const registry = registryWith(guardPlugin());
  const sessionId = sessionIn(workspace, registry);
  // The freeze pinned the plugin enabled. Live config now disables it, which a non-advisory entry cannot change.
  rewriteConfig(workspace, 'plugins:\n  guard:\n    enabled: false\n');
  expect(frozenProblems(workspace, sessionId, registry)).not.toMatch(/needs plugin/);
});

test('a frozen session with the plugin disabled at freeze time is refused even if live config enables it', () => {
  const workspace = workspaceWith({ plugins: 'plugins:\n  guard:\n    enabled: false\n', stageKey: '    guarded: null\n' });
  const registry = registryWith(guardPlugin());
  const sessionId = sessionIn(workspace, registry);
  writeFileSync(
    path.join(workspace, '.migent', 'sessions', sessionId, 'workflow.frozen.yaml'),
    readFileSync(path.join(workspace, '.migent', 'sessions', sessionId, 'workflow.frozen.yaml'), 'utf8')
      .replace('guarded: null', 'guarded: x'),
    'utf8',
  );
  rewriteConfig(workspace, 'plugins:\n  guard: {}\n');
  expect(frozenProblems(workspace, sessionId, registry)).toMatch(/stages\.one\.guarded needs plugin "guard"/);
});

test('a frozen session with a malformed live plugins section reports the plugin issue instead of throwing', () => {
  const workspace = workspaceWith({ plugins: '', stageKey: '' });
  const registry = registryWith(guardPlugin());
  const sessionId = sessionIn(workspace, registry);
  rewriteConfig(workspace, 'plugins: bad\n');
  const run = (): string => frozenProblems(workspace, sessionId, registry);
  expect(run).not.toThrow();
  expect(run()).toMatch(/plugins must be a mapping/);
});

test('a frozen session reports a default plugin that live config switches off when the frozen workflow sets its key', () => {
  const workspace = workspaceWith({ plugins: '', stageKey: '    guarded: x\n' });
  const registry = registryWith({ ...guardPlugin(), manifest: { ...guardPlugin().manifest, defaultEnabled: true } });
  const sessionId = sessionIn(workspace, registry);
  rewriteConfig(workspace, 'plugins:\n  guard:\n    enabled: false\n');
  expect(frozenProblems(workspace, sessionId, registry)).toMatch(/stages\.one\.guarded needs plugin "guard"/);
});
