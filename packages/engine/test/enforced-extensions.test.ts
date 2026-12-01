import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import type { ExtensionCatalog, Plugin, PluginRegistry, TObject, TSchema } from '@nodeint/migent-contracts';
import { createWorkflowSession } from '@nodeint/migent-session';
import { afterEach, describe, expect, test } from 'vitest';

import { pluginFreezeInput } from '../src/plugin-host/freeze.ts';
import { selectPlugins } from '../src/plugin-host/selection.ts';
import { FakeClient, registryOf, tempDir } from './support.ts';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const clients = registryOf({ fake: new FakeClient('fake', 'fake') });
const guardStage = { type: 'object', properties: { guarded: { type: ['string', 'null'] } } } as unknown as TObject;
const catalog: ExtensionCatalog = [{ plugin: 'guard', version: 1, fields: { stage: guardStage }, enforced: true }];

const guardPlugin = (extras: Partial<Plugin['manifest']> = {}): Plugin => ({
  manifest: {
    id: 'guard',
    version: '1.0.0',
    apiVersion: { major: 1, minor: 0 },
    advisory: false,
    configSchema: { type: 'object' } as unknown as TSchema,
    uses: { operations: [], events: [], session: [], artifacts: [], agents: false, config: [] },
    ...extras,
  },
  activate: () => undefined,
});
const registryWith = (...plugins: Plugin[]): PluginRegistry => ({
  ids: () => plugins.map((entry) => entry.manifest.id),
  get: (id) => plugins.find((entry) => entry.manifest.id === id),
});

const CONFIG = 'agents:\n  fake:\n    client: { type: fake }\n    model: m1\nroles:\n  developer:\n    agent: fake\n';
const WORKFLOW = 'schema_version: 8\nid: wf\nstages:\n  - id: one\n    role: developer\n';
const GUARDED_WORKFLOW = `${WORKFLOW}    guarded: x\n`;

function workspaceWith(options: { plugins: string; workflow: string }): string {
  const workspace = tempDir('migent-enforced-');
  roots.push(workspace);
  mkdirSync(path.join(workspace, '.migent', 'workflows'), { recursive: true });
  writeFileSync(path.join(workspace, '.migent', 'config.yaml'), CONFIG + options.plugins, 'utf8');
  writeFileSync(path.join(workspace, '.migent', 'workflows', 'wf.yaml'), options.workflow, 'utf8');
  return workspace;
}

const stageWith = (value: unknown) => ({ stages: [{ id: 'one', guarded: value }] });

describe('the freeze-time enforce hook', () => {
  const enforce = (registry: PluginRegistry, config: Record<string, unknown>, workflow: unknown): void => {
    pluginFreezeInput(registry, clients).enforce?.(config, workflow as Record<string, unknown>, catalog);
  };

  test('a set key is refused when the plugin is unregistered, with no plugins section', () => {
    expect(() => enforce(registryWith(), {}, stageWith('x'))).toThrow(
      expect.objectContaining({ code: 'extension-plugin-disabled', message: expect.stringContaining('stages.one.guarded') }),
    );
  });

  test('a set key is refused when the plugin is disabled in config', () => {
    const config = { plugins: { guard: { enabled: false } } };
    expect(() => enforce(registryWith(guardPlugin()), config, stageWith('x'))).toThrow(
      expect.objectContaining({ code: 'extension-plugin-disabled' }),
    );
  });

  test('a null key is accepted while the plugin is disabled or unregistered', () => {
    expect(() => enforce(registryWith(), {}, stageWith(null))).not.toThrow();
    const disabled = { plugins: { guard: { enabled: false } } };
    expect(() => enforce(registryWith(guardPlugin()), disabled, stageWith(null))).not.toThrow();
  });

  test('a set key is accepted when the plugin is registered and enabled', () => {
    expect(() => enforce(registryWith(guardPlugin()), { plugins: { guard: {} } }, stageWith('x'))).not.toThrow();
    expect(() => enforce(registryWith(guardPlugin({ defaultEnabled: true })), {}, stageWith('x'))).not.toThrow();
  });
});

describe('session creation with the catalog the freeze validates against', () => {
  const create = (workspace: string, registry: PluginRegistry): string => createWorkflowSession(workspace, 'wf', {
    task: 'task',
    resolveClient: clients,
    plugins: pluginFreezeInput(registry, clients),
    extensions: catalog,
  });

  test('is refused when the workflow sets an enforced key and the plugin is unregistered', () => {
    const workspace = workspaceWith({ plugins: '', workflow: GUARDED_WORKFLOW });
    expect(() => create(workspace, registryWith())).toThrow(expect.objectContaining({ code: 'extension-plugin-disabled' }));
  });

  test('is refused when the plugin is disabled in config', () => {
    const workspace = workspaceWith({ plugins: 'plugins:\n  guard:\n    enabled: false\n', workflow: GUARDED_WORKFLOW });
    expect(() => create(workspace, registryWith(guardPlugin()))).toThrow(
      expect.objectContaining({ code: 'extension-plugin-disabled' }),
    );
  });

  test('succeeds when the plugin is on, and when no key is set', () => {
    const on = workspaceWith({ plugins: 'plugins:\n  guard: {}\n', workflow: GUARDED_WORKFLOW });
    expect(() => create(on, registryWith(guardPlugin()))).not.toThrow();
    const unset = workspaceWith({ plugins: '', workflow: WORKFLOW });
    expect(() => create(unset, registryWith())).not.toThrow();
  });
});

describe('the resume gate', () => {
  const sessionOf = (workspace: string, registry: PluginRegistry): string => {
    const sessionId = createWorkflowSession(workspace, 'wf', {
      task: 'task',
      resolveClient: clients,
      plugins: pluginFreezeInput(registry, clients),
      extensions: catalog,
    });
    return path.join(workspace, '.migent', 'sessions', sessionId);
  };

  test('a set key is refused as extension-plugin-disabled when its owner is no longer registered', () => {
    const workspace = workspaceWith({ plugins: 'plugins:\n  guard: {}\n', workflow: GUARDED_WORKFLOW });
    const directory = sessionOf(workspace, registryWith(guardPlugin({ advisory: true })));
    const context = { registry: registryWith(), clients, extensions: catalog };
    expect(() => selectPlugins(workspace, directory, context)).toThrow(
      expect.objectContaining({ code: 'extension-plugin-disabled' }),
    );
  });

  test('a set key with a registered non-default plugin and no plugins section is refused, not skipped', () => {
    const workspace = workspaceWith({ plugins: '', workflow: GUARDED_WORKFLOW });
    // Created without plugin support, so the freeze has a set key and no plugins section.
    const sessionId = createWorkflowSession(workspace, 'wf', { task: 'task', resolveClient: clients, extensions: catalog });
    const directory = path.join(workspace, '.migent', 'sessions', sessionId);
    const context = { registry: registryWith(guardPlugin()), clients, extensions: catalog };
    expect(() => selectPlugins(workspace, directory, context)).toThrow(
      expect.objectContaining({ code: 'extension-plugin-disabled' }),
    );
  });

  test('a default plugin that live config switches off is refused, though the freeze never recorded it', () => {
    const workspace = workspaceWith({ plugins: '', workflow: GUARDED_WORKFLOW });
    const sessionId = createWorkflowSession(workspace, 'wf', { task: 'task', resolveClient: clients, extensions: catalog });
    const directory = path.join(workspace, '.migent', 'sessions', sessionId);
    const config = `${CONFIG}plugins:\n  guard:\n    enabled: false\n`;
    writeFileSync(path.join(workspace, '.migent', 'config.yaml'), config, 'utf8');
    const context = { registry: registryWith(guardPlugin({ defaultEnabled: true })), clients, extensions: catalog };
    expect(() => selectPlugins(workspace, directory, context)).toThrow(
      expect.objectContaining({ code: 'extension-plugin-disabled' }),
    );
  });

  test('a default plugin the freeze never recorded and live config leaves on keeps the set key accepted', () => {
    const workspace = workspaceWith({ plugins: '', workflow: GUARDED_WORKFLOW });
    const sessionId = createWorkflowSession(workspace, 'wf', { task: 'task', resolveClient: clients, extensions: catalog });
    const directory = path.join(workspace, '.migent', 'sessions', sessionId);
    const context = { registry: registryWith(guardPlugin({ defaultEnabled: true })), clients, extensions: catalog };
    expect(selectPlugins(workspace, directory, context).selected.map((entry) => entry.id)).toEqual(['guard']);
  });

  test('a plugin entry pinned in the freeze keeps its precedence over a later live disable', () => {
    const workspace = workspaceWith({ plugins: 'plugins:\n  guard: {}\n', workflow: GUARDED_WORKFLOW });
    const registry = registryWith(guardPlugin());
    const directory = sessionOf(workspace, registry);
    const config = `${CONFIG}plugins:\n  guard:\n    enabled: false\n`;
    writeFileSync(path.join(workspace, '.migent', 'config.yaml'), config, 'utf8');
    expect(() => selectPlugins(workspace, directory, { registry, clients, extensions: catalog })).not.toThrow();
  });

  test('a null-only freeze resumes while the plugin is unregistered', () => {
    const workspace = workspaceWith({ plugins: '', workflow: `${WORKFLOW}    guarded: null\n` });
    const directory = sessionOf(workspace, registryWith());
    const context = { registry: registryWith(), clients, extensions: catalog };
    expect(() => selectPlugins(workspace, directory, context)).not.toThrow();
  });

  test('a frozen session that sets the key is refused when config later disables the live plugin', () => {
    const workspace = workspaceWith({ plugins: 'plugins:\n  guard: {}\n', workflow: GUARDED_WORKFLOW });
    const registry = registryWith(guardPlugin({ advisory: true }));
    const directory = sessionOf(workspace, registry);
    const config = `${CONFIG}plugins:\n  guard:\n    enabled: false\n`;
    writeFileSync(path.join(workspace, '.migent', 'config.yaml'), config, 'utf8');
    expect(() => selectPlugins(workspace, directory, { registry, clients, extensions: catalog })).toThrow(
      expect.objectContaining({ code: 'extension-plugin-disabled' }),
    );
  });

  test('a frozen session without the key resumes when the plugin is disabled', () => {
    const workspace = workspaceWith({ plugins: 'plugins:\n  guard: {}\n', workflow: WORKFLOW });
    const registry = registryWith(guardPlugin({ advisory: true }));
    const directory = sessionOf(workspace, registry);
    const config = `${CONFIG}plugins:\n  guard:\n    enabled: false\n`;
    writeFileSync(path.join(workspace, '.migent', 'config.yaml'), config, 'utf8');
    expect(() => selectPlugins(workspace, directory, { registry, clients, extensions: catalog })).not.toThrow();
  });
});
