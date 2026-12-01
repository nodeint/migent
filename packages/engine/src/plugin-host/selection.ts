import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import type { ExtensionCatalog, PluginManifest, PluginRegistry } from '@nodeint/migent-contracts';
import { PLUGIN_EXTENSIONS } from '@nodeint/migent-contracts';
import type { ClientRegistry } from '@nodeint/migent-kernel';
import { ConfigurationError, enforcedExtensionIssues, loadWorkspaceConfig, pluginEntryIssues, registryManifests, resolvePluginTarget } from '@nodeint/migent-kernel';
import type { FrozenExtensions, InspectedPlugin, PluginsInspection, ReadRoleFreeze, WorkflowFreeze } from '@nodeint/migent-session';
import { effectiveConfigSection, effectivePluginEntries, readParsedEvents, readRoleFreeze, readWorkflowFreeze, WORKFLOW_FREEZE_FILE } from '@nodeint/migent-session';
import { isRecord } from '@nodeint/migent-workflow';

import { declaresAgent, defaultEnabledIds, isEnabledEntry, pluginClassifier } from './freeze.js';
import { legacyRoleStamp } from './legacy-role.js';

const PROMPT_CACHE_TTL = 'prompt_cache_ttl';

/** One plugin entry that runs in a session. */
export interface SelectedPlugin {
  readonly id: string;
  readonly version: string;
  readonly manifest: PluginManifest;
  /**
   * `frozen` runs the frozen config and target; `live` (advisory) runs the live config; `implicit` is a default
   * entry the freeze never recorded, run enabled with empty options at the current version.
   */
  readonly source: 'frozen' | 'live' | 'implicit';
  readonly config: Record<string, unknown>;
  /** The frozen agent target of a non-advisory `invokeAgent` plugin. Bound in a later phase. */
  readonly target: Record<string, unknown> | null;
}

/** A live entry that cannot run. The host records one `unavailable` failure for it at its first trigger. */
interface UnavailablePlugin {
  readonly id: string;
  readonly error: string;
}

export interface PluginSelection {
  readonly selected: readonly SelectedPlugin[];
  readonly unavailable: readonly UnavailablePlugin[];
  /** Unregistered ids the freeze never saw. They run for no hook. */
  readonly addedAfterFreeze: readonly string[];
}

export const NO_PLUGINS: PluginSelection = { selected: [], unavailable: [], addedAfterFreeze: [] };

interface FrozenRecord {
  readonly hash: string;
  readonly plugins: ReadonlyMap<string, { version: string | null; target: Record<string, unknown> | null }>;
}

function lastFrozenRecord(sessionDirectory: string): FrozenRecord | null {
  const events = readParsedEvents(path.join(sessionDirectory, 'events.jsonl')).filter((event) => event.event === 'plugins.frozen');
  const last = events.at(-1);
  if (last === undefined) return null;
  const list = Array.isArray(last.data.plugins) ? last.data.plugins as Record<string, unknown>[] : [];
  const plugins = new Map(list.map((row) => [String(row.id), {
    version: typeof row.version === 'string' ? row.version : null,
    target: isRecord(row.target) ? row.target : null,
  }] as const));
  return { hash: String(last.data.freeze_hash), plugins };
}

/**
 * Chain order (design D5). Defaults the freeze never recorded come first, then the recorded order of
 * `plugins.frozen`, which is the configuration order and includes advisory entries, then anything else.
 */
function chainOrder<T>(
  recorded: readonly string[],
  byId: ReadonlyMap<string, T>,
  implicit: ReadonlySet<string>,
): T[] {
  const seen = new Set(recorded);
  const unrecorded = [...implicit].filter((id) => !seen.has(id));
  const ids = [...new Set([...unrecorded, ...recorded, ...byId.keys()])];
  return ids.flatMap((id) => (byId.has(id) ? [byId.get(id) as T] : []));
}

/**
 * The default plugins that run implicitly: not frozen, not named by a live entry, and not disabled by the
 * live config. This covers an unrecorded default (old freeze) and an advisory default the live config omits.
 */
function implicitDefaults(
  registry: PluginRegistry,
  config: Record<string, unknown>,
  taken: ReadonlySet<string>,
): string[] {
  const live = isRecord(config.plugins) ? config.plugins : {};
  const disabled = (id: string): boolean => Object.hasOwn(live, id) && !isEnabledEntry(live[id]);
  return defaultEnabledIds(registry).filter((id) => !taken.has(id) && !disabled(id));
}

const refreshHint = (file: string): string => `Run: migent session continue --refresh-workflow (rewrites ${file}).`;

function assertFreezeMatches(sessionDirectory: string, frozen: FrozenRecord | null, role: boolean): FrozenRecord {
  // A role freeze lives in the event itself and was checked against its hash when it was read.
  if (role && frozen !== null) return frozen;
  const file = path.join(sessionDirectory, WORKFLOW_FREEZE_FILE);
  if (frozen === null) {
    throw new ConfigurationError(`${file} has a plugins section but the session recorded no plugins.frozen event. ${refreshHint(WORKFLOW_FREEZE_FILE)}`, { code: 'plugins-freeze-missing' });
  }
  const hash = createHash('sha256').update(readFileSync(file)).digest('hex');
  if (hash !== frozen.hash) {
    throw new ConfigurationError(`${file} does not match the recorded plugins.frozen event. ${refreshHint(WORKFLOW_FREEZE_FILE)}`, { code: 'plugins-freeze-mismatch' });
  }
  return frozen;
}

/**
 * The `plugins` section the session runs with: the frozen entries, then the live entries the freeze left live.
 * Undefined when neither names a plugin, which leaves only the registered defaults on.
 */
function effectivePluginsSection(
  freeze: ReadRoleFreeze | WorkflowFreeze,
  config: Record<string, unknown>,
  registry: PluginRegistry,
): Record<string, unknown> | undefined {
  const section = freeze.config.plugins;
  const kept = section?.kind === 'per_entry' ? section.liveEntries : [];
  return effectivePluginEntries(freeze, config, pluginClassifier(registry, kept));
}

/**
 * Resume gate, first step: an enforced plugin that is off must not have its keys set in the frozen workflow.
 * It runs before the owner step and before the empty-selection return, so a set key is refused with
 * `extension-plugin-disabled` whether the plugin is disabled, unregistered, or missing from an absent section.
 */
function assertEnforcedExtensions(
  freeze: ReadRoleFreeze | WorkflowFreeze,
  config: Record<string, unknown>,
  context: GateContext,
): void {
  if (!context.enforceExtensions || !('workflow' in freeze)) return;
  const [issue] = enforcedExtensionIssues({
    plugins: effectivePluginsSection(freeze, config, context.registry),
    manifests: registryManifests(context.registry),
    enforce: { catalog: context.catalog, workflow: freeze.workflow },
  });
  if (issue !== undefined) throw issue;
}

/** The recorded stage keys of `id` that the frozen workflow actually sets, as non-null values. */
function setStageKeys(freeze: ReadRoleFreeze | WorkflowFreeze, id: string): string[] {
  if (!('workflow' in freeze)) return [];
  return Object.values(freeze.workflow.stages).flatMap((stage) => Object.entries(stage.extensions?.[id] ?? {}))
    .filter(([, value]) => value !== null && value !== undefined).map(([key]) => key);
}

interface GateContext {
  readonly registry: PluginRegistry;
  readonly catalog: ExtensionCatalog;
  readonly recorded: FrozenExtensions;
  readonly sessionId: string;
  /** False for manual completion, which never refuses on extension compatibility. */
  readonly enforceExtensions: boolean;
}

const extensionAdvice = (sessionId: string): string =>
  `Use the Migent version that started session ${sessionId}, or start a new session.`;

function resumeGate(
  freeze: { extensions: FrozenExtensions },
  sessionDirectory: string,
  context: { registry: PluginRegistry; extensions?: ExtensionCatalog; enforceExtensions?: boolean },
): GateContext {
  const { registry, extensions = PLUGIN_EXTENSIONS, enforceExtensions = true } = context;
  return {
    registry,
    catalog: extensions,
    recorded: freeze.extensions,
    sessionId: path.basename(sessionDirectory),
    enforceExtensions,
  };
}

/**
 * Resume gate step 1. Every plugin that owns a frozen extension key, enabled, disabled, or advisory, must still
 * be registered and declare the extension version the session was frozen with.
 */
function assertExtensionOwners(context: GateContext, freeze: ReadRoleFreeze | WorkflowFreeze): void {
  const { registry, catalog, sessionId, recorded, enforceExtensions } = context;
  if (!enforceExtensions) return;
  for (const [id, record] of Object.entries(recorded.records)) {
    // A null stage value means unset, so a plugin whose only recorded stage keys are null owns nothing.
    const stageKeys = record.keys.stage;
    const nullOnly = stageKeys.length > 0 && setStageKeys(freeze, id).length === 0
      && Object.entries(record.keys).every(([level, keys]) => level === 'stage' || keys.length === 0);
    if (nullOnly) continue;
    if (!Object.values(record.keys).some((keys) => keys.length > 0)) continue;
    if (registry.get(id) === undefined) {
      throw new ConfigurationError(
        `Session ${sessionId} froze extension keys owned by plugin "${id}", which is no longer registered. ${extensionAdvice(sessionId)}`,
        { code: 'extension-unregistered', path: ['plugins', id] },
      );
    }
    const current = catalog.find((entry) => entry.plugin === id)?.version;
    if (current !== record.version) {
      throw new ConfigurationError(
        `Session ${sessionId} froze extension keys of plugin "${id}" at extension version ${record.version}, now ${current ?? 'none'}. ${extensionAdvice(sessionId)}`,
        { code: 'extension-version-changed', path: ['plugins', id] },
      );
    }
  }
}

/**
 * Resume gate step 2 for an enabled frozen plugin. A plugin with both a current catalog entry and a recorded
 * extension version is selected only when the versions agree and its frozen entry still validates, whatever its
 * semver. Any other plugin keeps the exact-semver rule.
 */
function assertFrozenCompatible(
  id: string,
  entry: unknown,
  context: GateContext & { manifest: PluginManifest; pinned: string | null },
): void {
  const { manifest, recorded, catalog, sessionId, enforceExtensions } = context;
  const record = recorded.records[id];
  const current = catalog.find((candidate) => candidate.plugin === id);
  const changed = `Plugin "${id}" changed version since the session was frozen (frozen ${context.pinned ?? 'unknown'}, now ${manifest.version}).`;
  if (record === undefined || current === undefined) {
    if (context.pinned !== manifest.version) {
      throw new ConfigurationError(changed, { code: 'plugin-version-changed', path: ['plugins', id] });
    }
    return;
  }
  if (enforceExtensions && record.version !== current.version) {
    throw new ConfigurationError(
      `Session ${sessionId} froze plugin "${id}" at extension version ${record.version}, now ${current.version}. ${extensionAdvice(sessionId)}`,
      { code: 'extension-version-changed', path: ['plugins', id] },
    );
  }
  const [issue] = pluginEntryIssues({ plugins: { [id]: entry }, manifests: new Map([[id, manifest]]) });
  if (issue !== undefined) {
    throw new ConfigurationError(
      `${changed} Its frozen configuration no longer validates: ${issue.message}`,
      { code: 'plugin-version-changed', path: issue.path ?? ['plugins', id] },
    );
  }
}

function frozenSelection(
  entries: Readonly<Record<string, unknown>>,
  frozen: FrozenRecord,
  context: GateContext,
): SelectedPlugin[] {
  const { registry } = context;
  const selected: SelectedPlugin[] = [];
  for (const [id, entry] of Object.entries(entries)) {
    if (!isEnabledEntry(entry)) continue;
    const pinned = frozen.plugins.get(id);
    const manifest = registry.get(id)?.manifest;
    if (manifest === undefined) {
      throw new ConfigurationError(`Plugin "${id}" is enabled in this session's freeze but is no longer registered.`, { code: 'plugin-unregistered', path: ['plugins', id] });
    }
    assertFrozenCompatible(id, entry, { ...context, manifest, pinned: pinned?.version ?? null });
    selected.push({ id, version: manifest.version, manifest, source: 'frozen', config: entry as Record<string, unknown>, target: pinned?.target ?? null });
  }
  return selected;
}

/** The message of a target that does not resolve; null when it resolves. */
function targetError(
  config: Record<string, unknown>,
  plugin: { id: string; entry: unknown },
  clients: ClientRegistry,
): string | null {
  try {
    resolvePluginTarget(config, plugin, clients);
    return null;
  } catch (caught) {
    if (!(caught instanceof ConfigurationError)) throw caught;
    return caught.message;
  }
}

/** A default entry with empty options: `live` when the freeze recorded it as advisory, else `implicit`. */
function implicitPlugin(
  id: string,
  registry: PluginRegistry,
  recorded: { live: ReadonlySet<string>; legacy: Readonly<Record<string, Record<string, unknown>>> },
): SelectedPlugin {
  const manifest = registry.get(id)?.manifest as PluginManifest;
  const source = recorded.live.has(id) ? 'live' : 'implicit';
  return { id, version: manifest.version, manifest, source, config: { ...recorded.legacy[id] }, target: null };
}

function liveSelection(
  live: readonly { id: string; value: unknown }[],
  context: { registry: PluginRegistry; clients: ClientRegistry; config: Record<string, unknown> },
): { selected: SelectedPlugin[]; unavailable: UnavailablePlugin[] } {
  const { registry, clients, config } = context;
  const manifests = registryManifests(registry);
  const selected: SelectedPlugin[] = [];
  const unavailable: UnavailablePlugin[] = [];
  for (const { id, value } of live) {
    if (!isEnabledEntry(value)) continue;
    const [issue] = pluginEntryIssues({ plugins: { [id]: value }, manifests });
    const manifest = registry.get(id)?.manifest;
    const needsTarget = issue === undefined && manifest !== undefined && declaresAgent(manifest);
    const error = issue?.message ?? (needsTarget ? targetError(config, { id, entry: value }, clients) : null);
    if (error !== null || manifest === undefined) unavailable.push({ id, error: error ?? `Plugin "${id}" is not registered.` });
    else {
      selected.push({
        id, version: manifest.version, manifest, source: 'live', config: value as Record<string, unknown>, target: null,
      });
    }
  }
  return { selected, unavailable };
}

/**
 * The live config. A session frozen without plugins keeps resuming while the live config is unreadable, as a
 * frozen workflow does; one frozen with plugins needs it for its live entries.
 */
function readLiveConfig(workspace: string, required: boolean): Record<string, unknown> {
  if (required) return loadWorkspaceConfig(workspace);
  try {
    return loadWorkspaceConfig(workspace);
  } catch {
    return {};
  }
}

/** The freeze a session's plugins come from: its role freeze, else its workflow freeze; `role` says which. */
function readFreeze(
  sessionDirectory: string,
  extensions?: ExtensionCatalog,
): { freeze: ReadRoleFreeze | WorkflowFreeze | null; role: boolean } {
  const role = readRoleFreeze(sessionDirectory);
  if (role !== null) return { freeze: role, role: true };
  return { freeze: readWorkflowFreeze(sessionDirectory, extensions === undefined ? {} : { extensions }), role: false };
}

/**
 * A role session created before #167 has no freeze; its stamped policies run under the implicit default, which a
 * live `enabled: false` still turns off.
 */
function legacySelection(workspace: string, sessionDirectory: string, registry: PluginRegistry): PluginSelection {
  const stamp = legacyRoleStamp(sessionDirectory);
  if (stamp === null) return NO_PLUGINS;
  const selected = implicitDefaults(registry, readLiveConfig(workspace, false), new Set())
    .map((id) => implicitPlugin(id, registry, { live: new Set(), legacy: { [PROMPT_CACHE_TTL]: stamp.options } }));
  return { selected, unavailable: [], addedAfterFreeze: [] };
}

/**
 * Which plugin entries run in an existing session, computed before any dispatch. Checks the freeze against the
 * recorded `plugins.frozen`, then each enabled frozen entry against the registry, then classifies and validates
 * the live entries. Throws a `ConfigurationError` (exit 2) for a mismatch, a missing or changed plugin.
 * Sessions whose freeze has no `plugins` section skip the freeze checks (older sessions).
 */
export function selectPlugins(
  workspace: string,
  sessionDirectory: string,
  context: {
    registry: PluginRegistry;
    clients: ClientRegistry;
    extensions?: ExtensionCatalog;
    enforceExtensions?: boolean;
  },
): PluginSelection {
  const { freeze, role } = readFreeze(sessionDirectory, context.extensions);
  if (freeze === null) return legacySelection(workspace, sessionDirectory, context.registry);
  const gate = resumeGate(freeze, sessionDirectory, context);
  const record = freeze.config.plugins;
  const frozenSection = record?.kind === 'per_entry' ? record : null;
  const config = readLiveConfig(workspace, frozenSection !== null);
  assertEnforcedExtensions(freeze, config, gate);
  assertExtensionOwners(gate, freeze);
  const defaults = defaultEnabledIds(context.registry);
  if (frozenSection === null && !Object.hasOwn(config, 'plugins') && defaults.length === 0) return NO_PLUGINS;
  const frozen = frozenSection === null
    ? null
    : assertFreezeMatches(sessionDirectory, lastFrozenRecord(sessionDirectory), role);
  const classify = pluginClassifier(context.registry, frozenSection?.liveEntries ?? []);
  const effective = effectiveConfigSection(freeze, config, { key: 'plugins', classifiers: { plugins: classify } });
  const entries = effective?.kind === 'per_entry' ? effective : { entries: {}, live: [], addedAfterFreeze: [] };
  const fromFreeze = frozen === null ? [] : frozenSelection(entries.entries, frozen, gate);
  const live = liveSelection(entries.live, { registry: context.registry, clients: context.clients, config });
  const taken = new Set([...Object.keys(entries.entries), ...entries.live.map((entry) => entry.id)]);
  const implicit = implicitDefaults(context.registry, config, taken)
    .map((id) => implicitPlugin(id, context.registry, {
      live: new Set(frozenSection?.liveEntries ?? []),
      legacy: 'legacy' in freeze ? freeze.legacy.options : {},
    }));
  const byId = new Map([...fromFreeze, ...live.selected, ...implicit].map((entry) => [entry.id, entry] as const));
  return {
    selected: chainOrder([...(frozen?.plugins.keys() ?? [])], byId, new Set(implicit.filter((entry) => entry.source === 'implicit').map((entry) => entry.id))),
    unavailable: live.unavailable,
    addedAfterFreeze: [...entries.addedAfterFreeze],
  };
}

/** The live facts of `session show`: the live advisory entries, and the unpinned ids. Never validates dispatch. */
interface ResolvedLive {
  keep: ReadonlySet<string>;
  live: InspectedPlugin[];
  implicit: InspectedPlugin[];
  added: string[];
  /** Why the live config could not be read when selection still runs the implicit defaults; else null. */
  unreadable: string | null;
}

/**
 * The live config for inspection. Like selection, a freeze without a plugins section tolerates an unreadable
 * config and still lists the implicit defaults, so the cause is returned for `live_unavailable`.
 */
function readInspectionConfig(
  workspace: string,
  required: boolean,
): { config: Record<string, unknown>; unreadable: string | null } {
  try {
    return { config: loadWorkspaceConfig(workspace), unreadable: null };
  } catch (caught) {
    if (required || !(caught instanceof ConfigurationError)) throw caught;
    return { config: {}, unreadable: caught.message };
  }
}

function resolveLive(
  workspace: string,
  sessionDirectory: string,
  registry: PluginRegistry,
): ResolvedLive | null {
  const freeze = readRoleFreeze(sessionDirectory) ?? readWorkflowFreeze(sessionDirectory);
  if (freeze === null) return null;
  const section = freeze.config.plugins?.kind === 'per_entry' ? freeze.config.plugins : null;
  const defaults = defaultEnabledIds(registry);
  const { config, unreadable } = readInspectionConfig(workspace, section !== null || defaults.length === 0);
  if (section === null && !Object.hasOwn(config, 'plugins') && defaults.length === 0) return null;
  const classify = pluginClassifier(registry, section?.liveEntries ?? []);
  const effective = effectiveConfigSection(freeze, config, { key: 'plugins', classifiers: { plugins: classify } });
  const per = effective?.kind === 'per_entry' ? effective : { entries: {}, live: [], addedAfterFreeze: [] };
  const live = per.live.map(({ id, value }): InspectedPlugin => ({
    id, version: registry.get(id)?.manifest.version ?? null, enabled: isEnabledEntry(value), advisory: true,
  }));
  const recordedLive = new Set(section?.liveEntries ?? []);
  const taken = new Set([...Object.keys(per.entries), ...per.live.map((entry) => entry.id)]);
  const implicit = implicitDefaults(registry, config, taken).map((id): InspectedPlugin => ({
    id,
    version: registry.get(id)?.manifest.version ?? null,
    enabled: true,
    advisory: registry.get(id)?.manifest.advisory === true,
    ...(recordedLive.has(id) ? {} : { source: 'implicit' as const }),
  }));
  return { keep: new Set(Object.keys(per.entries)), live, implicit, added: [...per.addedAfterFreeze], unreadable };
}

/**
 * Adds the facts that need the live config and the registry to an inspection: the live advisory entries replace
 * the frozen advisory rows, implicit default entries are listed, rows follow chain order, and `added_after_freeze`
 * lists the ids the freeze never pinned. These checks do not depend on the freeze hash, the frozen versions or
 * the registered plugins, so a mismatch or a missing plugin never hides them. When the live config cannot be read
 * or is invalid, the cause is recorded in `live_unavailable` and the frozen rows stay. With no inspection (a
 * session that recorded no plugin data), a section appears only when an implicit default is active.
 */
export function withLivePlugins(
  inspection: PluginsInspection | null,
  context: { workspace: string; sessionDirectory: string; registry: PluginRegistry },
): PluginsInspection | null {
  try {
    const resolved = resolveLive(context.workspace, context.sessionDirectory, context.registry);
    if (resolved === null) return inspection === null ? null : { ...inspection, added_after_freeze: [] };
    const base = inspection ?? EMPTY_INSPECTION;
    const frozen = base.active.filter((row) => resolved.keep.has(row.id));
    const byId = new Map([...frozen, ...resolved.live, ...resolved.implicit].map((row) => [row.id, row] as const));
    const active = chainOrder(base.active.map((row) => row.id), byId, new Set(resolved.implicit.filter((row) => row.source === 'implicit').map((row) => row.id)));
    if (inspection === null && active.length === 0) return null;
    return { ...base, active, added_after_freeze: resolved.added, live_unavailable: resolved.unreadable };
  } catch (caught) {
    if (!(caught instanceof ConfigurationError)) throw caught;
    return inspection === null ? null : { ...inspection, live_unavailable: caught.message };
  }
}

const EMPTY_INSPECTION: PluginsInspection = {
  active: [], invocations: [], added_after_freeze: null, live_unavailable: null, holds: [], freeze_mismatch: null,
  unrecorded: [],
};
