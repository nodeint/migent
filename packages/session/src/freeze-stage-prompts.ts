import { isRecord } from '@nodeint/migent-workflow';

import { corrupt } from './freeze-corrupt.js';
import { type FrozenExtensionRecord, STAGE_PROMPTS_OWNER } from './freeze-extensions.js';

/** One section a plugin adds to a stage's start prompt, frozen at creation. */
export interface FrozenStagePrompt {
  readonly title: string;
  readonly body: string;
}

/** Contributions by stage id, then plugin id. Empty for a freeze written without any. */
export type FrozenStagePrompts = Readonly<Record<string, Readonly<Record<string, FrozenStagePrompt>>>>;

/**
 * The written targets with each contribution added under `targets.<stage>.extensions.$stage_prompts.<plugin>`.
 * A stage without a target (an unattended or verify-only stage) has no start prompt, so its results are dropped.
 */
export function withStagePrompts(
  targets: Record<string, Record<string, unknown>>,
  results: FrozenStagePrompts,
): Record<string, Record<string, unknown>> {
  return Object.fromEntries(Object.entries(targets).map(([stage, target]) => {
    const byPlugin = Object.entries(results[stage] ?? {});
    if (byPlugin.length === 0) return [stage, target];
    const prompts: Record<string, FrozenStagePrompt> = {};
    for (const [plugin, { title, body }] of byPlugin) prompts[plugin] = { title, body };
    const agentKeys = target.extensions as Record<string, unknown> | undefined;
    const extensions = { ...agentKeys, [STAGE_PROMPTS_OWNER]: prompts };
    return [stage, { ...target, extensions }];
  }));
}

/** The contributions of a freeze body's `targets`. A freeze without any reads as having none. */
export function readFrozenStagePrompts(
  parsed: Record<string, unknown>,
  context: {
    readonly records: Readonly<Record<string, FrozenExtensionRecord>>;
    readonly filePath: string;
  },
): FrozenStagePrompts {
  const { records, filePath } = context;
  const prompts: Record<string, Record<string, FrozenStagePrompt>> = {};
  if (!isRecord(parsed.targets)) return prompts;
  for (const [stage, target] of Object.entries(parsed.targets)) {
    if (!isRecord(target) || !isRecord(target.extensions)) continue;
    const owner = target.extensions[STAGE_PROMPTS_OWNER];
    if (owner === undefined) continue;
    const at = `targets.${stage}.extensions.${STAGE_PROMPTS_OWNER}`;
    if (!isRecord(owner)) throw corrupt(filePath, `${at} must be a mapping`);
    for (const [plugin, entry] of Object.entries(owner)) {
      if (records[plugin] === undefined) throw corrupt(filePath, `${at}.${plugin} has no extensions.${plugin} record`);
      (prompts[stage] ??= {})[plugin] = readPromptEntry(entry, `${at}.${plugin}`, filePath);
    }
  }
  return prompts;
}

function readPromptEntry(entry: unknown, where: string, filePath: string): FrozenStagePrompt {
  const text = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';
  if (!isRecord(entry) || !text(entry.title)) throw corrupt(filePath, `${where}.title must be non-blank text`);
  if (!text(entry.body)) throw corrupt(filePath, `${where}.body must be non-blank text`);
  return { title: entry.title, body: entry.body };
}
