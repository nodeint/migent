import type { Plugin, PluginEventProposal, PluginHandler, PluginManifest } from '@nodeint/migent-contracts';
import { LlmPluginConfig, NonBlankString } from '@nodeint/migent-contracts';

import { buildPrompt } from './build.js';
import { cleanTitle } from './clean.js';

export { buildPrompt } from './build.js';
export { cleanTitle } from './clean.js';

export const AUTOTITLE_PLUGIN_ID = 'autotitle';
const DEFAULT_TIMEOUT_SEC = 60;

export const autotitleManifest: PluginManifest = {
  id: AUTOTITLE_PLUGIN_ID,
  version: '1.0.0',
  apiVersion: { major: 1, minor: 5 },
  advisory: true,
  uses: { operations: [], events: ['session.started'], session: ['prior_artifacts'], artifacts: [], agents: true, title: true, config: [] },
  defaults: { timeout_sec: DEFAULT_TIMEOUT_SEC },
  configSchema: { type: 'object', properties: { ...LlmPluginConfig.properties, instructions: NonBlankString }, additionalProperties: false },
};

const NONE: readonly PluginEventProposal[] = [{ kind: 'none' }];

function taskOf(input: Parameters<PluginHandler>[0]): string {
  const { session } = input;
  if (typeof session.task === 'string' && session.task.trim() !== '') return session.task;
  const { task } = session.status;
  return typeof task === 'string' && task.trim() !== '' ? task : (session.task_summary ?? '');
}

/** One agent call per session without a title. A prepared session the user titled makes none. */
const proposeTitle = (instructions: string | undefined): PluginHandler => async (input, call) => {
  const activated = input.session.trigger.event === 'session.activated';
  // The core rejects a title for a titled prepared session, so skip the agent call.
  if (activated && typeof input.session.status.title === 'string' && input.session.status.title.trim() !== '') return NONE;
  const task = taskOf(input);
  if (task.trim() === '') {
    if (activated) throw new Error('No task text to title.');
    return NONE;
  }
  const { handoff } = input.session.status;
  const hasHandoff = handoff !== undefined && handoff !== null;
  const priorArtifacts = hasHandoff ? (await call.session.priorArtifacts()).entries : undefined;
  const result = await call.agents.invoke(buildPrompt({ task, instructions, priorArtifacts }));
  if (result.error !== null) throw new Error(`The title agent failed: ${result.error}`);
  const title = cleanTitle(result.text ?? '');
  if (title === '') throw new Error('The title agent returned no usable title.');
  return [{ kind: 'title', title }];
};

export const autotitlePlugin: Plugin = {
  manifest: autotitleManifest,
  activate: (options, migent) => {
    const { instructions } = options;
    migent.events.on('session.started', proposeTitle(typeof instructions === 'string' ? instructions : undefined));
  },
};
