import { AGENT_CORE_PROPERTIES, ROLE_CORE_PROPERTIES } from './config.js';
import {
  EXTENSION_KEY_PATTERN,
  EXTENSION_LEVELS,
  type ExtensionCatalog,
  type ExtensionLevel,
  LIFECYCLE_POINTS,
  PLUGIN_EXTENSIONS,
  type PluginExtension,
  REASON_CLASSES,
} from './extension-catalog.js';
import { HandoffDocument } from './handoff.js';
import { SESSION_EVENT_SCHEMAS } from './session-events.js';
import { STAGE_CORE_PROPERTIES, WORKFLOW_CORE_PROPERTIES } from './workflow.js';

/** Keys that earlier schema versions removed. A plugin may not claim them. */
export const LEGACY_EXTENSION_KEYS: Readonly<Record<ExtensionLevel, readonly string[]>> = {
  workflow: ['outputs', 'requires'],
  stage: ['produces', 'model', 'options'],
  agent: ['options', 'provider', 'resume_policy'],
  role: ['options', 'default_model', 'instructions'],
  response: ['response_extensions'],
};

/** The top-level keys of every `HandoffDocument` variant. A new core handoff field joins this list by itself. */
export const CORE_HANDOFF_KEYS: readonly string[] = [
  ...new Set(HandoffDocument.anyOf.flatMap((variant) => Object.keys(variant.properties))),
];

const CORE_KEYS: Readonly<Record<ExtensionLevel, readonly string[]>> = {
  workflow: Object.keys(WORKFLOW_CORE_PROPERTIES),
  stage: Object.keys(STAGE_CORE_PROPERTIES),
  agent: Object.keys(AGENT_CORE_PROPERTIES),
  role: Object.keys(ROLE_CORE_PROPERTIES),
  response: CORE_HANDOFF_KEYS,
};

/** The core keys of a level, without any plugin key. */
export function coreExtensionLevelKeys(level: ExtensionLevel): readonly string[] {
  return CORE_KEYS[level];
}

function entryIssues(entry: PluginExtension, seen: Set<string>): string[] {
  const issues: string[] = [];
  if (!EXTENSION_KEY_PATTERN.test(entry.plugin)) {
    issues.push(`Extension plugin id "${entry.plugin}" must match ${EXTENSION_KEY_PATTERN.source}.`);
  }
  if (seen.has(entry.plugin)) issues.push(`Plugin "${entry.plugin}" has more than one extension entry.`);
  seen.add(entry.plugin);
  if (!Number.isInteger(entry.version) || entry.version < 1) {
    issues.push(`Plugin "${entry.plugin}" extension version must be a positive integer.`);
  }
  const responseKeys = Object.keys(entry.fields.response?.properties ?? {});
  if (entry.fields.response !== undefined && responseKeys.length !== 1) {
    issues.push(`Plugin "${entry.plugin}" response field must have exactly one property, the plugin id.`);
  }
  issues.push(...declarationIssues(entry));
  return issues;
}

const DECLARED_NAME = /^[a-z][a-z0-9_.]*$/;

/** Rules for the lifecycle, event, reason, file, and legacy declarations of one entry. */
function declarationIssues(entry: PluginExtension): string[] {
  return [
    ...triggerIssues(entry),
    ...eventIssues(entry),
    ...reasonAndFileIssues(entry),
    ...legacyIssues(entry),
  ];
}

const stageKeysOf = (entry: PluginExtension): string[] => Object.keys(entry.fields.stage?.properties ?? {});

function triggerIssues(entry: PluginExtension): string[] {
  const who = `Plugin "${entry.plugin}"`;
  const keys = stageKeysOf(entry);
  const missing = (what: string, key: string): string[] =>
    keys.includes(key) ? [] : [`${who} ${what} "${key}" is not one of its stage keys.`];
  const issues = Object.entries(entry.triggers ?? {}).flatMap(([point, key]) =>
    (LIFECYCLE_POINTS as readonly string[]).includes(point)
      ? missing(`${point} trigger`, key)
      : [`${who} declares unknown lifecycle point "${point}".`]);
  const { unattended } = entry;
  if (unattended === undefined) return issues;
  issues.push(...missing('unattended trigger', unattended.trigger));
  if (!DECLARED_NAME.test(unattended.execution_kind)) {
    issues.push(`${who} unattended execution_kind must match ${DECLARED_NAME.source}.`);
  }
  return issues;
}

/** A declared event kind must be new: it may not repeat in another entry or take a core event name. */
function declaredEventKindIssues(catalog: ExtensionCatalog): string[] {
  const owners = new Map<string, string>(SESSION_EVENT_SCHEMAS.map((entry) => [entry.event, 'the core']));
  const issues: string[] = [];
  for (const entry of catalog) {
    for (const kind of new Set((entry.events ?? []).map((event) => event.kind))) {
      const owner = owners.get(kind);
      if (owner !== undefined) issues.push(`Event kind "${kind}" of plugin "${entry.plugin}" is already declared by ${owner}.`);
      else owners.set(kind, `plugin "${entry.plugin}"`);
    }
  }
  return issues;
}

function eventIssues(entry: PluginExtension): string[] {
  const who = `Plugin "${entry.plugin}"`;
  const issues: string[] = [];
  const kinds = new Set<string>();
  for (const event of entry.events ?? []) {
    if (kinds.has(event.kind)) issues.push(`${who} declares event "${event.kind}" twice.`);
    kinds.add(event.kind);
    if (!DECLARED_NAME.test(event.kind)) {
      issues.push(`${who} event kind "${event.kind}" must match ${DECLARED_NAME.source}.`);
    }
  }
  return issues;
}

function reasonAndFileIssues(entry: PluginExtension): string[] {
  const who = `Plugin "${entry.plugin}"`;
  const issues = Object.entries(entry.reasons ?? {})
    .filter(([, cls]) => !(REASON_CLASSES as readonly string[]).includes(cls))
    .map(([reason, cls]) => `${who} reason "${reason}" has unknown class "${String(cls)}".`);
  const report = entry.files?.report;
  if (report !== undefined && entry.files?.names.includes(report.file) !== true) {
    issues.push(`${who} report file "${report.file}" must be one of its declared file names.`);
  }
  if (entry.diagnostics === 'rules' && entry.rules === undefined) {
    issues.push(`${who} sets diagnostics: rules without rules.`);
  }
  return issues;
}

function legacyIssues(entry: PluginExtension): string[] {
  const who = `Plugin "${entry.plugin}"`;
  const { legacy } = entry;
  if (legacy === undefined) return [];
  const issues: string[] = [];
  if (legacy.keys.length === 0) issues.push(`${who} legacy block must list at least one key.`);
  if (legacy.unattended !== null && !legacy.keys.includes(legacy.unattended.trigger)) {
    issues.push(`${who} legacy unattended trigger "${legacy.unattended.trigger}" must be one of its legacy keys.`);
  }
  return issues;
}

function keyIssues(where: { plugin: string; level: ExtensionLevel }, key: string, claimed: Set<string>): string[] {
  const { plugin, level } = where;
  const issues: string[] = [];
  if (!EXTENSION_KEY_PATTERN.test(key)) issues.push(`Plugin "${plugin}" ${level} key "${key}" must match ${EXTENSION_KEY_PATTERN.source}.`);
  if (claimed.has(key)) issues.push(`The ${level} key "${key}" is claimed twice (plugin "${plugin}").`);
  claimed.add(key);
  if (level === 'response' && key !== plugin) issues.push(`Plugin "${plugin}" response key "${key}" must equal the plugin id.`);
  if (CORE_KEYS[level].includes(key)) issues.push(`Plugin "${plugin}" claims the core ${level} key "${key}".`);
  if (LEGACY_EXTENSION_KEYS[level].includes(key)) issues.push(`Plugin "${plugin}" claims the legacy ${level} key "${key}".`);
  return issues;
}

/** Every rule violation of a catalog, as messages. Empty when the catalog is valid. */
export function extensionCatalogIssues(catalog: ExtensionCatalog): string[] {
  const seen = new Set<string>();
  const issues = catalog.flatMap((entry) => entryIssues(entry, seen));
  issues.push(...declaredEventKindIssues(catalog));
  const legacyOwners = new Map<string, string>();
  for (const entry of catalog) {
    for (const key of entry.legacy?.keys ?? []) {
      const owner = legacyOwners.get(key);
      if (owner !== undefined) issues.push(`The legacy key "${key}" appears in the legacy blocks of "${owner}" and "${entry.plugin}".`);
      legacyOwners.set(key, entry.plugin);
    }
  }
  for (const level of EXTENSION_LEVELS) {
    const claimed = new Set<string>();
    for (const entry of catalog) {
      const keys = Object.keys(entry.fields[level]?.properties ?? {});
      issues.push(...keys.flatMap((key) => keyIssues({ plugin: entry.plugin, level }, key, claimed)));
    }
  }
  return issues;
}

/** Throws when a catalog breaks a rule. Runs when the module loads, as `assertConfigSections` does. */
export function assertExtensionCatalog(catalog: ExtensionCatalog): void {
  const issues = extensionCatalogIssues(catalog);
  if (issues.length > 0) throw new Error(`Invalid plugin extension catalog: ${issues.join(' ')}`);
}

assertExtensionCatalog(PLUGIN_EXTENSIONS);
