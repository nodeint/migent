import type { RuleView } from '@nodeint/migent-contracts';
import { completionPoints, definiteConditionalReach, dependencyClosure } from '@nodeint/migent-contracts';

import type { CollectedOutputs } from '../draft/outputs.js';
import type { DraftStage } from '../draft/problems.js';
import { DraftProblems } from '../draft/problems.js';
import { draftGraphView } from '../graph-view.js';
import { pyRepr } from '../record.js';

const SCHEMA_VERSION_2 = 2;

/** The draft view for the conditional-reach rules, which read neither completion nor the schema version. */
function reachView(stages: readonly DraftStage[]): RuleView {
  return draftGraphView(stages, { schemaVersion: SCHEMA_VERSION_2, completionStage: null, complete: true });
}

/** Maps each stage in the reach of a readable `run_when` stage to the first such stage that reaches it. */
function reachedByRunWhen(stages: readonly DraftStage[]): Map<string, string> {
  const view = reachView(stages);
  const members = new Map<string, string>();
  for (const source of stages) {
    if (source.runWhen.state !== 'valid' || source.runWhen.value === null) continue;
    for (const member of definiteConditionalReach(view, source.id)) {
      if (!members.has(member)) members.set(member, source.id);
    }
  }
  return members;
}

/** The conditional (`run_when`) membership the draft can prove from readable edges. */
export function draftConditionalStages(stages: readonly DraftStage[]): Map<string, string> {
  return reachedByRunWhen(stages);
}

/** The runtime's cross-stage rules over whatever each stage could read. A rule is skipped only when a
 * unit it reads is unreadable — never because an unrelated field or stage failed.
 */
export interface GraphProblemsContext {
  readonly rawCount: number;
  readonly declaredIds: ReadonlySet<string>;
  readonly completionStage: string | null;
  readonly outputs: CollectedOutputs;
  readonly version2: boolean;
  readonly problems: DraftProblems;
}

/** The stage list and shared view every cross-stage rule reads. */
interface GraphScope {
  readonly stages: readonly DraftStage[];
  readonly view: RuleView;
}

export function collectGraphProblems(stages: readonly DraftStage[], context: GraphProblemsContext): void {
  const { rawCount: rawStageCount, problems } = context;
  // An unreadable id or a duplicate leaves some stage's fields unknown, but each check below reads only
  // what its own finding needs, so the rest of the graph is still checked.
  const structurallyComplete = stages.length === rawStageCount;
  const routesComplete = !stages.some((stage) => stage.routes.state === 'invalid');
  const view = draftGraphView(stages, {
    schemaVersion: context.version2 ? SCHEMA_VERSION_2 : 1,
    completionStage: context.completionStage,
    complete: structurallyComplete,
  });
  const scope: GraphScope = { stages, view };

  // A missing route set or an uncollected stage could hide the route back, so both must be readable.
  if (routesComplete && structurallyComplete) collectMaxRevisionsProblems(scope, problems);
  collectConditionalReachProblems(scope, context);
  collectVerifyPathProblems(scope, context);
}

/** Each `max_revisions` needs some route back to its stage. */
function collectMaxRevisionsProblems(scope: GraphScope, problems: DraftProblems): void {
  const targets = new Set<string>();
  for (const stage of scope.view.stages) {
    if (stage.routes.state === 'valid') for (const target of stage.routes.value) targets.add(target);
  }
  for (const stage of scope.stages) {
    if (stage.maxRevisions.state === 'invalid' || stage.maxRevisions.value === null) continue;
    if (targets.has(stage.id)) continue;
    problems.addMessage(
      'invalid-value',
      `stages.${stage.id}.max_revisions requires a route back to ${stage.id}.`,
      ['stages', stage.index, 'max_revisions'],
    );
  }
}

/** A `run_when` skip must not bypass a verify or leave a published output missing. */
function collectConditionalReachProblems(scope: GraphScope, context: GraphProblemsContext): void {
  const { stages } = scope;
  const { outputs, problems } = context;
  // Conditional reach uses only readable edges; anything found this way is definitely reached, so an
  // unrelated broken `depends_on`, unreadable stage, or malformed route elsewhere hides nothing.
  const reachedBy = reachedByRunWhen(stages);
  for (const stage of stages) {
    const source = reachedBy.get(stage.id);
    if (source === undefined || !mayHaveVerify(stage)) continue;
    problems.addMessage(
      'invalid-value',
      `stages.${stage.id}.verify is reached through run_when stage ${source}; a skip would bypass this verify.`,
      ['stages', stage.index, 'verify'],
    );
  }
  outputs.values.forEach((output, at) => {
    const source = reachedBy.get(output.fromStage);
    if (source === undefined) return;
    const origin =
      source === output.fromStage
        ? `run_when stage ${source}`
        : `stages.${output.fromStage}, which is reached through run_when stage ${source}`;
    problems.addMessage(
      'invalid-artifact',
      `outputs ${pyRepr(output.name)} comes from ${origin}; a skip would leave it missing.`,
      ['outputs', outputs.indexes[at] ?? at, 'from_stage'],
    );
  });
}

/** A stage whose verify list is unknown-but-present or non-empty; an invalid list is reported elsewhere. */
function mayHaveVerify(stage: DraftStage): boolean {
  if (stage.verify.state === 'invalid') return false;
  return !(stage.verify.state === 'valid' && stage.verify.value.length === 0);
}

/** Every verify stage must be on each provable path to complete. */
function collectVerifyPathProblems(scope: GraphScope, context: GraphProblemsContext): void {
  const { stages, view } = scope;
  const points = completionPoints(view);
  if (points.size === 0) return;
  for (const stage of stages) {
    if (stage.verify.state !== 'valid' || stage.verify.value.length === 0) continue;
    for (const point of points) {
      if (point === stage.id || dependencyClosure(view, point).has(stage.id)) continue;
      context.problems.addMessage(
        'invalid-value',
        `stages.${stage.id}.verify is not on every path to complete: ${point} does not depend on ${stage.id}.`,
        ['stages', stage.index, 'verify'],
      );
    }
  }
}
