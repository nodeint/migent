import type { EntryClassifier, ExtensionCatalog, SessionEventRecord } from '@nodeint/migent-contracts';
import { utcNow } from '@nodeint/migent-kernel';

import { sessionEventLog } from './event-log.js';

/** What `plugins.frozen` lists: every pinned entry and every advisory entry, as plain data. */
export type PluginsFrozenEntries = SessionEventRecord<'plugins.frozen'>['data']['plugins'];

/**
 * What a freeze write needs from the plugin host, supplied as plain functions so session never imports the
 * host or the plugins: the classifier of the `plugins` section, and the validation that yields the snapshot.
 */
export interface PluginFreezeInput {
  readonly classify: EntryClassifier;
  /**
   * Adds the entries the config does not name but that run by default (design D1, D4), so the freeze pins them.
   * Returns the config unchanged when there are none.
   */
  readonly withDefaults?: (config: Record<string, unknown>) => Record<string, unknown>;
  /**
   * Validates the merged config's plugin entries, and the workflow's inline agents and stage keys when given,
   * and returns the snapshot. Throws a `ConfigurationError`.
   */
  /**
   * Refuses a workflow that sets the keys of an `enforced` catalog entry while its plugin is disabled or not
   * registered. Runs on every workflow freeze, with or without a `plugins` section, and receives the catalog the
   * freeze validates against. Throws a `ConfigurationError`.
   */
  readonly enforce?: (
    config: Record<string, unknown>,
    workflow: Record<string, unknown>,
    catalog: ExtensionCatalog,
  ) => void;
  readonly snapshot: (config: Record<string, unknown>, workflow?: Record<string, unknown>) => PluginsFrozenEntries;
  /**
   * Evaluates `responseContract` (plugin API 1.2) of every enabled plugin with a response entry, for each stage
   * of the workflow, in chain order. Returns the active results by stage id and plugin id; an inactive stage is
   * absent. Throws a `ConfigurationError` for a throw or an invalid result.
   */
  readonly responseContracts?: (
    config: Record<string, unknown>,
    workflow: Record<string, unknown>,
  ) => PluginResponseResults;
  /** Evaluates `stagePrompt` (plugin API 1.5) the same way: active contributions by stage and plugin. */
  readonly stagePrompts?: StagePromptEvaluator;
}

/** Evaluates `stagePrompt` (plugin API 1.5) of every enabled plugin that has one, by stage and plugin. */
type StagePromptEvaluator = (
  config: Record<string, unknown>,
  workflow: Record<string, unknown>,
) => Readonly<Record<string, Readonly<Record<string, { readonly title: string; readonly body: string }>>>>;

/** One active `responseContract` result. */
export interface PluginResponseResult {
  readonly required: boolean;
  readonly instructions: string;
}

/** The active results of `responseContract`: stage id, then plugin id. */
export type PluginResponseResults = Readonly<Record<string, Readonly<Record<string, PluginResponseResult>>>>;

/**
 * Records `plugins.frozen` for a freeze that was just written, bound to its hash. The caller holds the session
 * lock and owns the commit. Does nothing when the freeze carried no plugin snapshot.
 */
export function recordPluginsFrozen(
  sessionDirectory: string,
  written: { readonly hash: string; readonly plugins?: PluginsFrozenEntries },
): void {
  if (written.plugins === undefined) return;
  sessionEventLog.record(sessionDirectory, {
    event: 'plugins.frozen',
    timestamp: utcNow(),
    data: { freeze_hash: written.hash, plugins: [...written.plugins] },
  });
}
