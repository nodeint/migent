import type { RuleField, RuleStageView, RuleView } from './extension-catalog.js';

/**
 * Pure graph helpers over the detached workflow view. Catalog `rules` read them, and so do the strict workflow
 * parser and the draft collector, which share one implementation. The strict parser supplies a view whose fields are
 * all `valid`; the draft collector supplies whatever it could read, and every helper then uses only the edges it can
 * prove.
 */

const COMPLETE = 'complete';
/** The first schema version with leaf completion and no `completion.stage`. */
const SCHEMA_VERSION_2 = 2;

type StageIndex = ReadonlyMap<string, RuleStageView>;

/** The value of a field when it is readable, else `undefined`. */
export function validValue<T>(field: RuleField<T>): T | undefined {
  return field.state === 'valid' ? field.value : undefined;
}

const indexOf = (view: RuleView): StageIndex => new Map(view.stages.map((stage) => [stage.id, stage]));

function dependsOf(index: StageIndex, id: string): readonly string[] | undefined {
  const stage = index.get(id);
  return stage === undefined ? undefined : validValue(stage.depends_on);
}

function routesOf(index: StageIndex, id: string): readonly string[] | undefined {
  const stage = index.get(id);
  return stage === undefined ? undefined : validValue(stage.routes);
}

function closureOf(index: StageIndex, stageId: string): Set<string> {
  const seen = new Set<string>();
  const pending = [...(dependsOf(index, stageId) ?? [])];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    if (seen.has(next)) continue;
    seen.add(next);
    pending.push(...(dependsOf(index, next) ?? []));
  }
  return seen;
}

function closureKnownOf(index: StageIndex, stageId: string): boolean {
  const pending = [stageId];
  const seen = new Set<string>();
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    if (seen.has(next)) continue;
    seen.add(next);
    const depends = dependsOf(index, next);
    if (depends === undefined) return false;
    pending.push(...depends);
  }
  return true;
}

/** Every stage `stageId` depends on, transitively, through the readable `depends_on` lists. */
export function dependencyClosure(view: RuleView, stageId: string): Set<string> {
  return closureOf(indexOf(view), stageId);
}

/** True when `stageId` and every stage it depends on, transitively, is in the view with a readable list. */
export function dependencyClosureKnown(view: RuleView, stageId: string): boolean {
  return closureKnownOf(indexOf(view), stageId);
}

function successorsOf(view: RuleView, index: StageIndex, member: string): string[] {
  const found = view.stages
    .filter((other) => dependsOf(index, other.id)?.includes(member) === true)
    .map((other) => other.id);
  const routes = routesOf(index, member);
  if (routes === undefined || !closureKnownOf(index, member)) return found;
  const closure = closureOf(index, member);
  for (const target of routes) if (target !== COMPLETE && !closure.has(target)) found.push(target);
  return found;
}

/**
 * The stages a skip of `stageId` definitely leaves without a current completion: the stage itself, its readable
 * dependents, and its forward route targets, repeated until nothing changes. A route target counts as forward
 * only when the member's whole dependency chain is readable and the target is outside its dependency closure.
 */
export function definiteConditionalReach(view: RuleView, stageId: string): Set<string> {
  const index = indexOf(view);
  const reach = new Set<string>([stageId]);
  const pending = [stageId];
  for (let member = pending.pop(); member !== undefined; member = pending.pop()) {
    for (const next of successorsOf(view, index, member)) {
      if (reach.has(next) || !index.has(next)) continue;
      reach.add(next);
      pending.push(next);
    }
  }
  return reach;
}

/** True when the stage has readable routes and none of them leads anywhere, and no stage depends on it. */
function isProvableLeaf(view: RuleView, index: StageIndex, stage: RuleStageView): boolean {
  const routes = routesOf(index, stage.id);
  if (routes === undefined || routes.length > 0) return false;
  return !view.stages.some((other) => dependsOf(index, other.id)?.includes(stage.id) === true);
}

/**
 * How the points are ordered, which decides the first stage a bypass rule names. `stage`: each stage in turn, a
 * stage that routes to `complete` and a leaf side by side (the strict parser). `routes-first`: every explicit
 * route to `complete`, then every leaf (the draft collector).
 */
export type CompletionOrder = 'stage' | 'routes-first';

/** The stages from which a run can complete, as far as the view proves them. */
export function completionPoints(view: RuleView, order: CompletionOrder = 'routes-first'): Set<string> {
  const index = indexOf(view);
  const points = new Set<string>();
  const version2 = view.schema_version >= SCHEMA_VERSION_2;
  if (!version2 && view.completion_stage !== null && closureKnownOf(index, view.completion_stage)) {
    points.add(view.completion_stage);
  }
  // A leaf is provable only when every stage and every dependency list is readable.
  const leavesProvable = version2 && view.complete && view.stages.every((stage) => stage.depends_on.state === 'valid');
  const addExplicit = (stage: RuleStageView): void => {
    const routesToComplete = routesOf(index, stage.id)?.includes(COMPLETE) === true;
    if (routesToComplete && closureKnownOf(index, stage.id)) points.add(stage.id);
  };
  const addLeaf = (stage: RuleStageView): void => {
    if (leavesProvable && isProvableLeaf(view, index, stage)) points.add(stage.id);
  };
  if (order === 'stage') {
    for (const stage of view.stages) {
      addExplicit(stage);
      addLeaf(stage);
    }
    return points;
  }
  view.stages.forEach(addExplicit);
  view.stages.forEach(addLeaf);
  return points;
}
