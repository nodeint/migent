import type {
  ExtensionCatalog,
  PluginExtension,
  RuleField,
  RuleProblem,
  RuleView,
} from '@nodeint/migent-contracts';
import { isValid } from '@nodeint/migent-contracts';

import type { DraftStage } from './draft/problems.js';
import { extensionIssues } from './extensions.js';
import { draftGraphView, type RuleSource, strictGraphView } from './graph-view.js';
import type { StageSpec } from './model.js';
import { isRecord } from './record.js';

/** How many catalog entries' unattended triggers are set on the raw stage. */
export function unattendedTriggers(catalog: ExtensionCatalog, item: Record<string, unknown>): number {
  return catalog.filter((entry) => {
    const value = entry.unattended === undefined ? undefined : item[entry.unattended.trigger];
    return value !== undefined && value !== null;
  }).length;
}

/** The artifact file names every entry of the catalog reserves, in catalog order. */
export function reservedArtifactNames(catalog: ExtensionCatalog): string[] {
  return catalog.flatMap((entry) => entry.files?.names ?? []);
}

/** The reserved names of entries whose trigger key is set on a stage, with that key, for the legacy `produces` rule. */
function reservedNamesOfStage(
  catalog: ExtensionCatalog,
  rawStage: Record<string, unknown>,
): { name: string; trigger: string }[] {
  const isSet = (key: string): boolean => rawStage[key] !== undefined && rawStage[key] !== null;
  return catalog.flatMap((entry) => {
    const triggers = Object.values(entry.triggers ?? {});
    if (entry.unattended !== undefined) triggers.push(entry.unattended.trigger);
    const trigger = triggers.find(isSet);
    return trigger === undefined ? [] : namesWithTrigger(entry, trigger);
  });
}

function namesWithTrigger(entry: PluginExtension, trigger: string): { name: string; trigger: string }[] {
  return (entry.files?.names ?? []).map((name) => ({ name, trigger }));
}

/** The message of a legacy `produces` artifact that equals a reserved name of the stage, or null. */
export function reservedProducesProblem(
  catalog: ExtensionCatalog,
  rawStage: Record<string, unknown>,
  produced: { stageId: string; artifact: string | null },
): string | null {
  const hit = reservedNamesOfStage(catalog, rawStage).find((reserved) => reserved.name === produced.artifact);
  if (hit === undefined) return null;
  return `stages.${produced.stageId}.produces.artifact cannot be ${hit.name} on a stage with ${hit.trigger}.`;
}

/** Each claimed key of the entry: absent when unset or null, invalid against its field schema, else a detached copy. */
function rawKeys(entry: PluginExtension, rawStage: Record<string, unknown>): Record<string, RuleField<unknown>> {
  const keys: Record<string, RuleField<unknown>> = {};
  for (const [key, schema] of Object.entries(entry.fields.stage?.properties ?? {})) {
    const value = rawStage[key];
    if (value === undefined || value === null) keys[key] = { state: 'absent' };
    else keys[key] = isValid(schema, value) ? { state: 'valid', value: structuredClone(value) } : { state: 'invalid' };
  }
  return keys;
}

function rawStageAt(data: Record<string, unknown>, index: number): Record<string, unknown> {
  const raw: unknown = Array.isArray(data.stages) ? data.stages[index] : undefined;
  return isRecord(raw) ? raw : {};
}

/** The graph view with each stage's keys of `entry` filled in from the raw document. */
function withEntryKeys(entry: PluginExtension, source: RuleSource, graph: RuleView): RuleView {
  return {
    ...graph,
    stages: graph.stages.map((stage) => ({ ...stage, keys: rawKeys(entry, rawStageAt(source.data, stage.index)) })),
  };
}

/** The view of a fully parsed workflow for one entry's rules. */
export function strictRuleView(
  entry: PluginExtension,
  source: RuleSource,
  stages: Record<string, StageSpec>,
): RuleView {
  return withEntryKeys(entry, source, strictGraphView(stages, source, source.data));
}

/** The view of a partially valid draft for one entry's rules. */
export function draftRuleView(entry: PluginExtension, source: RuleSource, stages: readonly DraftStage[]): RuleView {
  return withEntryKeys(entry, source, draftGraphView(stages, source));
}

/** True when a rule problem sits at or below the path of the stage key. */
function covers(problems: readonly RuleProblem[], keyPath: readonly (string | number)[]): boolean {
  const below = (problem: RuleProblem): boolean => keyPath.every((segment, at) => problem.path[at] === segment);
  return problems.some(below);
}

/** The label of a raw stage in a message: its trimmed id, else its list index, as the generic check labels it. */
function rawStageLabel(raw: Record<string, unknown>, index: number): string {
  const id = typeof raw.id === 'string' && raw.id.trim() !== '' ? raw.id.trim() : String(index);
  return `stages.${id}`;
}

/**
 * The generic schema problems of an entry's stage keys that no rule problem covers. An entry with
 * `diagnostics: rules` reports a key through its rules. Every raw stage mapping is checked, including one the rule
 * view cannot hold (a missing, unreadable, or duplicate id), so a malformed value never passes and independent keys
 * stay reported next to a rule problem on another key. A key the rules cover keeps the rule's problem. The generic
 * check treats a null stage key as unset, as the rule view does.
 */
function uncoveredKeyProblems(
  entry: PluginExtension,
  site: { data: Record<string, unknown>; found: readonly RuleProblem[] },
): RuleProblem[] {
  const open: PluginExtension = { ...entry };
  delete (open as { diagnostics?: unknown }).diagnostics;
  const { data, found } = site;
  const rawStages: readonly unknown[] = Array.isArray(data.stages) ? data.stages : [];
  const problems: RuleProblem[] = [];
  rawStages.forEach((raw, index) => {
    if (!isRecord(raw)) return;
    const target = { mapping: raw, label: rawStageLabel(raw, index), base: ['stages', index] };
    for (const issue of extensionIssues([open], 'stage', target)) {
      const key = String(issue.path[target.base.length]);
      if (!covers(found, [...target.base, key])) problems.push(issue);
    }
  });
  return problems;
}

/** Every rule problem of every entry of the catalog, entries in catalog order. */
export function catalogRuleProblems(
  catalog: ExtensionCatalog,
  source: RuleSource,
  build: (entry: PluginExtension) => RuleView,
): RuleProblem[] {
  const problems: RuleProblem[] = [];
  for (const entry of catalog) {
    if (entry.rules === undefined) continue;
    const view = build(entry);
    const found = entry.rules(view);
    problems.push(...found);
    if (entry.diagnostics === 'rules') problems.push(...uncoveredKeyProblems(entry, { data: source.data, found }));
  }
  return problems;
}
