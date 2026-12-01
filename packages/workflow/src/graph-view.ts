import type { RuleStageView, RuleView } from '@nodeint/migent-contracts';

import type { DraftStage } from './draft/problems.js';
import type { StageSpec } from './model.js';
import { isRecord } from './record.js';

/** The facts of a document's shape that the cross-stage rules read besides the stages. */
export interface GraphFacts {
  readonly schemaVersion: number;
  readonly completionStage: string | null;
  /** True when every declared stage is in the view. */
  readonly complete: boolean;
}

/** The facts plus the raw document, which the rules of a catalog entry read their own keys from. */
export interface RuleSource extends GraphFacts {
  readonly data: Record<string, unknown>;
}

type Routes = Readonly<Record<string, string | readonly string[] | undefined>>;

/** Every stage id or `complete` the routes name, repeats kept. */
function routeNames(routes: Routes): string[] {
  return Object.values(routes).flatMap((value) => {
    if (typeof value === 'string') return [value];
    return Array.isArray(value) ? [...value] : [];
  });
}

/** The position of the stage with `id` in the raw `stages` list; `fallback` when it cannot be found. */
function rawIndexOf(data: Record<string, unknown>, id: string, fallback: number): number {
  if (!Array.isArray(data.stages)) return fallback;
  const found = data.stages.findIndex(
    (raw: unknown) => isRecord(raw) && typeof raw.id === 'string' && raw.id.trim() === id,
  );
  return found === -1 ? fallback : found;
}

function viewOf(source: GraphFacts, stages: readonly RuleStageView[]): RuleView {
  return {
    schema_version: source.schemaVersion,
    completion_stage: source.completionStage,
    stages,
    complete: source.complete,
  };
}

/** The graph view of a fully parsed workflow: every field is `valid`, and no stage carries entry keys. */
export function strictGraphView(
  stages: Record<string, StageSpec>,
  source: GraphFacts,
  data: Record<string, unknown> = {},
): RuleView {
  const views = Object.values(stages).map((stage, index): RuleStageView => ({
    id: stage.id,
    index: rawIndexOf(data, stage.id, index),
    has_role: { state: 'valid', value: stage.kind === 'role' },
    depends_on: { state: 'valid', value: [...stage.dependsOn] },
    routes: { state: 'valid', value: routeNames(stage.routes) },
    run_when: { state: 'valid', value: stage.runWhen !== null && stage.runWhen !== undefined },
    keys: {},
  }));
  return viewOf(source, views);
}

/** The graph view of a partially valid draft: each field is `valid` only when the collector could read it. */
export function draftGraphView(stages: readonly DraftStage[], source: GraphFacts): RuleView {
  const views = stages.map((stage): RuleStageView => ({
    id: stage.id,
    index: stage.index,
    has_role: stage.kind === null ? { state: 'invalid' } : { state: 'valid', value: stage.kind === 'role' },
    depends_on: stage.dependsOn.state === 'valid'
      ? { state: 'valid', value: [...stage.dependsOn.value] }
      : { state: 'invalid' },
    // An omitted decision means no routes; only an unreadable one is unknown.
    routes: stage.routes.state === 'invalid'
      ? { state: 'invalid' }
      : { state: 'valid', value: routeNames(stage.routes.value) },
    run_when: stage.runWhen.state === 'invalid'
      ? { state: 'invalid' }
      : { state: 'valid', value: stage.runWhen.state === 'valid' && stage.runWhen.value !== null },
    keys: {},
  }));
  return viewOf(source, views);
}
