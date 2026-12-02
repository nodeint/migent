import type { Plugin, PluginRegistry, PluginStagePrompt } from '@nodeint/migent-contracts';
import { ConfigurationError } from '@nodeint/migent-kernel';

import { coreOnly, isMapping, stageInput,type StageSite } from './response-contracts.js';

type Mapping = Record<string, unknown>;
type Results = Record<string, Record<string, PluginStagePrompt>>;

function invalid(id: string, stageId: string, reason: string): ConfigurationError {
  return new ConfigurationError(`Plugin "${id}" stage prompt for stage "${stageId}" is invalid: ${reason}`, {
    code: 'plugin-stage-prompt-invalid',
    path: ['plugins', id, 'stages', stageId],
  });
}

function evaluate(plugin: Plugin, stage: Mapping & { id: string }, site: StageSite): PluginStagePrompt | null {
  const { id } = plugin.manifest;
  let result: unknown;
  try {
    result = plugin.stagePrompt?.(stageInput(site, plugin, stage));
  } catch (error) {
    throw invalid(id, stage.id, `stagePrompt threw: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (result === null || result === undefined) return null;
  if (!isMapping(result) || typeof result.title !== 'string' || result.title.trim() === ''
    || /[\r\n]/.test(result.title)) {
    throw invalid(id, stage.id, '`title` must be non-blank single-line text.');
  }
  if (typeof result.body !== 'string' || result.body.trim() === '') {
    throw invalid(id, stage.id, '`body` must be non-blank text.');
  }
  return { title: result.title, body: result.body };
}

/**
 * Evaluates `stagePrompt` of every enabled plugin for each stage of the workflow mapping, at freeze time only.
 * Throws a `ConfigurationError` for a throw or an invalid result, so session creation stops with exit 2.
 */
export function evaluateStagePrompts(registry: PluginRegistry, config: Mapping, workflow: Mapping): Results {
  const entries = isMapping(config.plugins) ? Object.entries(config.plugins) : [];
  const plugins = entries.flatMap(([id, entry]) => {
    const plugin = registry.get(id);
    return plugin?.stagePrompt === undefined || (isMapping(entry) && entry.enabled === false) ? [] : [plugin];
  });
  const core = coreOnly(registry, 'workflow', workflow);
  delete core.stages;
  const site: StageSite = { registry, config, workflow, core };
  const results: Results = {};
  for (const stage of (Array.isArray(workflow.stages) ? workflow.stages : []).filter(isMapping)) {
    const { id } = stage;
    if (typeof id !== 'string') continue;
    for (const plugin of plugins) {
      const result = evaluate(plugin, { ...stage, id }, site);
      if (result !== null) (results[id] ??= {})[plugin.manifest.id] = result;
    }
  }
  return results;
}
