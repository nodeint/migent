import type { RuleView } from '@nodeint/migent-contracts';
import { definiteConditionalReach, dependencyClosure as closureOf } from '@nodeint/migent-contracts';

import { ConfigurationError } from './errors.js';
import { strictGraphView } from './graph-view.js';
import type { StageSpec, WorkflowOutput } from './model.js';
import { isRoleStage } from './model.js';
import { pyRepr } from './record.js';

const SCHEMA_VERSION_2 = 2;
const viewCache = new WeakMap<Record<string, StageSpec>, RuleView>();
const reachCache = new WeakMap<Record<string, StageSpec>, Map<string, Set<string>>>();

/** The detached graph view of a parsed stage set, built once per set. */
function stageGraphView(stages: Record<string, StageSpec>): RuleView {
  let view = viewCache.get(stages);
  if (view === undefined) {
    view = strictGraphView(stages, { schemaVersion: SCHEMA_VERSION_2, completionStage: null, complete: true });
    viewCache.set(stages, view);
  }
  return view;
}

/**
 * Stages a skip of `stageId` can leave without a current completion: the stage itself, its dependents,
 * and its forward route targets, repeated until nothing changes. A route back to a stage in the
 * member's dependency closure is not a forward target.
 */
export function conditionalReach(stages: Record<string, StageSpec>, stageId: string): Set<string> {
  let cache = reachCache.get(stages);
  if (cache === undefined) {
    cache = new Map();
    reachCache.set(stages, cache);
  }
  let reach = cache.get(stageId);
  if (reach === undefined) {
    reach = definiteConditionalReach(stageGraphView(stages), stageId);
    cache.set(stageId, reach);
  }
  return reach;
}

/** Every stage in the reach of a run_when stage, mapped to the first run_when stage that reaches it. */
export function conditionalStages(stages: Record<string, StageSpec>): Map<string, string> {
  const members = new Map<string, string>();
  for (const stage of Object.values(stages)) {
    if ((stage.runWhen === null || stage.runWhen === undefined)) continue;
    for (const reached of conditionalReach(stages, stage.id)) {
      if (!members.has(reached)) members.set(reached, stage.id);
    }
  }
  return members;
}

export function validateConditionalStages(stages: Record<string, StageSpec>, outputs: readonly WorkflowOutput[]): void {
  const members = conditionalStages(stages);
  if (members.size === 0) return;
  for (const stage of Object.values(stages)) {
    const source = members.get(stage.id);
    if (source === undefined || stage.verify.length === 0) continue;
    throw new ConfigurationError(
      `stages.${stage.id}.verify is reached through run_when stage ${source}; a skip would bypass this verify.`,
    );
  }
  for (const output of outputs) {
    const source = members.get(output.fromStage);
    if (source === undefined) continue;
    const origin =
      source === output.fromStage
        ? `run_when stage ${source}`
        : `stages.${output.fromStage}, which is reached through run_when stage ${source}`;
    throw new ConfigurationError(
      `outputs ${pyRepr(output.name)} comes from ${origin}; a skip would leave it missing.`,
    );
  }
}

/** A route value is one stage id, `complete`, or a list of stage ids. */
export function routeTargets(target: string | readonly string[] | undefined): readonly string[] {
  if (typeof target === 'string') return [target];
  if (Array.isArray(target)) return target;
  return [];
}

/** Every stage id a route set names, without `complete`. Repeats are kept. */
function stageRouteTargets(
  routes: Readonly<Record<string, string | readonly string[] | undefined>>,
): string[] {
  return Object.values(routes).flatMap(routeTargets).filter((target) => target !== 'complete');
}

export function routeListsStage(target: string | readonly string[] | undefined, stageId: string): boolean {
  return routeTargets(target).includes(stageId);
}

export function validateStageGraph(stages: Record<string, StageSpec>): void {
  const targets = routedStageIds(stages);
  for (const stage of Object.values(stages)) validateStageLinks(stages, stage, targets);
}

/** Every stage id named as a route target by any stage. */
function routedStageIds(stages: Record<string, StageSpec>): Set<string> {
  const targets = new Set<string>();
  for (const stage of Object.values(stages)) {
    for (const target of stageRouteTargets(stage.routes)) targets.add(target);
  }
  return targets;
}

function validateStageLinks(stages: Record<string, StageSpec>, stage: StageSpec, targets: ReadonlySet<string>): void {
  const missingDep = stage.dependsOn.find((dep) => !Object.hasOwn(stages, dep));
  if (missingDep !== undefined) {
    throw new ConfigurationError(
      `stages.${stage.id}.depends_on is not a declared stage: ${missingDep}`,
    );
  }
  if (stage.maxRevisions !== null && !targets.has(stage.id)) {
    throw new ConfigurationError(
      `stages.${stage.id}.max_revisions requires a route back to ${stage.id}.`,
    );
  }
  if (stage.resumeFrom !== null && !isRoleStage(stages[stage.resumeFrom])) {
    throw new ConfigurationError(
      `stages.${stage.id}.session.resume_from must name a role stage: ${stage.resumeFrom}.`,
    );
  }
}

export function dependencyClosure(stages: Record<string, StageSpec>, stageId: string): Set<string> {
  return closureOf(stageGraphView(stages), stageId);
}
