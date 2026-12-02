import {
  PLUGIN_DEFAULT_ON_ERROR,
  PLUGIN_DEFAULT_TIMEOUT_SEC,
  type PluginOnError,
} from '@nodeint/migent-contracts';

import type { SelectedPlugin } from './selection.js';

/** The `on_error` applied to a plugin: config, manifest default, core default. Advisory is always `ignore`. */
export function resolveOnError(plugin: SelectedPlugin): PluginOnError {
  if (plugin.manifest.advisory) return 'ignore';
  const configured = plugin.config.on_error;
  if (configured === 'ignore' || configured === 'stop' || configured === 'fail') return configured;
  return plugin.manifest.defaults?.on_error ?? PLUGIN_DEFAULT_ON_ERROR;
}

/** The invocation deadline in seconds: config, then manifest default, then core default. */
export function resolveTimeoutSec(plugin: SelectedPlugin): number {
  const configured = plugin.config.timeout_sec;
  if (typeof configured === 'number' && configured > 0) return configured;
  return plugin.manifest.defaults?.timeout_sec ?? PLUGIN_DEFAULT_TIMEOUT_SEC;
}
