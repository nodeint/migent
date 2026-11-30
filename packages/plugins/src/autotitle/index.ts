import type { Plugin, PluginEventProposal, PluginHandler, PluginManifest } from '@nodeint/migent-contracts';
import { LlmPluginConfig } from '@nodeint/migent-contracts';

import { buildPrompt } from './build.js';
import { cleanTitle } from './clean.js';

export { buildPrompt } from './build.js';
export { cleanTitle } from './clean.js';

export const AUTOTITLE_PLUGIN_ID = 'autotitle';
const DEFAULT_TIMEOUT_SEC = 60;

export const autotitleManifest: PluginManifest = {
  id: AUTOTITLE_PLUGIN_ID,
  version: '1.0.0',
  apiVersion: { major: 1, minor: 4 },
  advisory: true,
  uses: { operations: [], events: ['session.started'], session: [], artifacts: [], agents: true, title: true, config: [] },
  defaults: { timeout_sec: DEFAULT_TIMEOUT_SEC },
  configSchema: { type: 'object', properties: LlmPluginConfig.properties, additionalProperties: false },
};

const NONE: readonly PluginEventProposal[] = [{ kind: 'none' }];

function taskOf(input: Parameters<PluginHandler>[0]): string {
  const { task } = input.session.status;
  return typeof task === 'string' && task.trim() !== '' ? task : (input.session.task_summary ?? '');
}

/** One agent call per new session. A prepared session is user-titled, so it makes none. */
const proposeTitle: PluginHandler = async (input, call) => {
  if (input.session.trigger.event === 'session.activated') return NONE;
  const task = taskOf(input);
  if (task.trim() === '') return NONE;
  const result = await call.agents.invoke(buildPrompt(task));
  if (result.error !== null) throw new Error(`The title agent failed: ${result.error}`);
  const title = cleanTitle(result.text ?? '');
  if (title === '') throw new Error('The title agent returned no usable title.');
  return [{ kind: 'title', title }];
};

export const autotitlePlugin: Plugin = {
  manifest: autotitleManifest,
  activate: (_options, migent) => {
    migent.events.on('session.started', proposeTitle);
  },
};
