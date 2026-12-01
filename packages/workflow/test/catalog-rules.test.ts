import type { ExtensionCatalog, RuleView, TObject } from '@nodeint/migent-contracts';
import { completionPoints, definiteConditionalReach, dependencyClosure } from '@nodeint/migent-contracts';
import { expect, test } from 'vitest';

import { collectWorkflowDraft, parseWorkflowMapping } from '../src/index.ts';

type Mapping = Record<string, unknown>;

const stageSchema = {
  type: 'object',
  properties: { gate: { type: 'string' }, gate_note: { type: 'string' } },
} as unknown as TObject;

/** A test entry: `gate` must not be set together with `gate_note`, and a gated stage must be a leaf. */
const gateCatalog = (rulesCalls: RuleView[] = [], reportInvalid = true): ExtensionCatalog => [
  {
    plugin: 'gate',
    version: 1,
    fields: { stage: stageSchema },
    files: { names: ['gate.md'] },
    triggers: { 'outcome.proposed': 'gate' },
    diagnostics: 'rules',
    rules: (view) => {
      rulesCalls.push(view);
      return view.stages.flatMap((stage) => {
        const note = stage.keys.gate_note;
        const {gate} = stage.keys;
        if (gate?.state === 'invalid' && reportInvalid) {
          return [{ message: `stages.${stage.id}.gate must be text.`, path: ['stages', stage.index, 'gate'], code: 'invalid-gate' }];
        }
        if (note?.state === 'valid' && gate?.state !== 'valid') {
          return [{ message: `stages.${stage.id}.gate_note requires gate.`, path: ['stages', stage.index, 'gate_note'], code: 'invalid-gate' }];
        }
        return [];
      });
    },
  },
];

const stage = (id: string, extra: Mapping = {}): Mapping => ({ id, role: 'developer', depends_on: [], ...extra });
const doc = (stages: Mapping[], extra: Mapping = {}): Mapping => ({ schema_version: 7, id: 'flow', stages, ...extra });

test('a catalog rule problem on the strict path throws with its message, path, and code', () => {
  const data = doc([stage('a', { gate_note: 'x' })]);
  expect(() => parseWorkflowMapping(data, 'f.yaml', { extensions: gateCatalog() })).toThrowError(
    expect.objectContaining({ message: 'stages.a.gate_note requires gate.', code: 'invalid-gate', path: ['stages', 0, 'gate_note'] }),
  );
});

test('every catalog entry rule runs on a valid document with every field valid', () => {
  const calls: RuleView[] = [];
  parseWorkflowMapping(doc([stage('a', { gate: 'x' })]), 'f.yaml', { extensions: gateCatalog(calls) });
  expect(calls).toHaveLength(1);
  expect(calls[0]?.stages[0]?.has_role).toEqual({ state: 'valid', value: true });
  expect(calls[0]?.stages[0]?.keys.gate).toEqual({ state: 'valid', value: 'x' });
});

test('a catalog rule problem on the draft path is reported with its own path next to an unrelated invalid field', () => {
  const result = collectWorkflowDraft(
    doc([stage('a', { gate_note: 'x' }), stage('b', { ask: 'bot' })]),
    'f.yaml',
    { extensions: gateCatalog() },
  );
  expect(result.document).toBeNull();
  const problem = result.problems.find((item) => item.code === 'invalid-gate');
  expect(problem).toMatchObject({ message: 'stages.a.gate_note requires gate.', path: ['stages', 0, 'gate_note'] });
  expect(result.problems.some((item) => item.path?.join('.') === 'stages.1.ask')).toBe(true);
});

test('diagnostics: rules replaces the generic schema issue with the rule problem, with its path and code', () => {
  const data = doc([stage('a', { gate: 5 }), stage('b', { ask: 'bot' })]);
  const result = collectWorkflowDraft(data, 'f.yaml', { extensions: gateCatalog() });
  expect(result.document).toBeNull();
  expect(result.problems.some((item) => item.message.startsWith('Missing or invalid stages.a.gate'))).toBe(false);
  expect(result.problems.find((item) => item.code === 'invalid-gate')).toMatchObject({
    message: 'stages.a.gate must be text.',
    path: ['stages', 0, 'gate'],
  });
  expect(result.problems.some((item) => item.path?.join('.') === 'stages.1.ask')).toBe(true);
});

test('a malformed key reaches the rule as invalid, and the strict parser rejects it with the rule problem', () => {
  const calls: RuleView[] = [];
  const data = doc([stage('a', { gate: 5 })]);
  expect(() => parseWorkflowMapping(data, 'f.yaml', { extensions: gateCatalog(calls) })).toThrowError(
    expect.objectContaining({ message: 'stages.a.gate must be text.', code: 'invalid-gate', path: ['stages', 0, 'gate'] }),
  );
  expect(calls[0]?.stages[0]?.keys.gate).toEqual({ state: 'invalid' });
});

test('a malformed key is never accepted when the rules stay silent about it', () => {
  const data = doc([stage('a', { gate: 5 })]);
  const catalog = gateCatalog([], false);
  expect(() => parseWorkflowMapping(data, 'f.yaml', { extensions: catalog })).toThrowError('Missing or invalid stages.a.gate.');
  const result = collectWorkflowDraft(data, 'f.yaml', { extensions: catalog });
  expect(result.document).toBeNull();
  expect(result.problems.map((item) => item.message)).toContain('Missing or invalid stages.a.gate.');
});

test('a null key is unset on both paths while a malformed non-null value is still rejected', () => {
  const catalog = gateCatalog([], false);
  const unset = doc([stage('a', { gate: null })]);
  expect(() => parseWorkflowMapping(unset, 'f.yaml', { extensions: catalog })).not.toThrow();
  const draft = collectWorkflowDraft(unset, 'f.yaml', { extensions: catalog });
  expect(draft.problems.map((item) => item.message)).not.toContain('Missing or invalid stages.a.gate.');
  const bad = doc([stage('a', { gate: 5 })]);
  expect(() => parseWorkflowMapping(bad, 'f.yaml', { extensions: catalog })).toThrowError('Missing or invalid stages.a.gate.');
});

test('a null key is unset under default diagnostics too, including on a stage with no id', () => {
  const catalog: ExtensionCatalog = [{ ...gateCatalog()[0]!, diagnostics: undefined, rules: () => [] }];
  const unset = doc([stage('a', { gate: null })]);
  expect(() => parseWorkflowMapping(unset, 'f.yaml', { extensions: catalog })).not.toThrow();
  const draft = collectWorkflowDraft(unset, 'f.yaml', { extensions: catalog });
  expect(draft.problems.map((item) => item.message)).not.toContain('Missing or invalid stages.a.gate.');
  const bad = doc([stage('a', { gate: 5 })]);
  expect(() => parseWorkflowMapping(bad, 'f.yaml', { extensions: catalog })).toThrowError('Missing or invalid stages.a.gate.');
  const noId = doc([{ role: 'developer', depends_on: [], gate: null }, { role: 'developer', depends_on: [], gate: 5 }]);
  const result = collectWorkflowDraft(noId, 'f.yaml', { extensions: catalog });
  const messages = result.problems.map((item) => item.message);
  expect(messages).not.toContain('Missing or invalid stages.0.gate.');
  expect(messages).toContain('Missing or invalid stages.1.gate.');
});

test('a rule cannot change the author input or the parsed stage graph through the view', () => {
  const nested = { gate: 'x', depends_on: [] as string[] };
  const mutating: ExtensionCatalog = [{
    ...gateCatalog()[0]!,
    rules: (view) => {
      const [first] = view.stages;
      if (first?.keys.gate?.state === 'valid') (first.keys.gate.value as string[] | string) = 'changed';
      (first?.depends_on as { value?: string[] } | undefined)?.value?.push('ghost');
      return [];
    },
  }];
  const data = doc([stage('a', nested)]);
  const document = parseWorkflowMapping(data, 'f.yaml', { extensions: mutating });
  expect(nested.gate).toBe('x');
  expect(nested.depends_on).toEqual([]);
  expect(document.stages.a?.dependsOn).toEqual([]);
});

test('a declared file name is reserved for an artifact file on the strict and draft paths', () => {
  const data = doc([stage('a', { artifacts: ['out'] })], { artifacts: { out: { file: 'gate.md' } } });
  expect(() => parseWorkflowMapping(data, 'f.yaml', { extensions: gateCatalog() })).toThrowError('artifacts.out.file cannot be gate.md.');
  const result = collectWorkflowDraft(data, 'f.yaml', { extensions: gateCatalog() });
  expect(result.problems.map((item) => item.message)).toContain('artifacts.out.file cannot be gate.md.');
});

test('reservation follows the catalog: a catalog without the entry accepts the name', () => {
  const data = doc([stage('a', { artifacts: ['out'] })], { artifacts: { out: { file: 'gate.md' } } });
  expect(() => parseWorkflowMapping(data, 'f.yaml', { extensions: [] })).not.toThrow();
});

test('under legacy produces, a declared name is rejected on a stage whose trigger is set', () => {
  const data = { schema_version: 4, id: 'flow', stages: [stage('a', { gate: 'x', produces: { artifact: 'gate.md' } })] };
  expect(() => parseWorkflowMapping(data, 'f.yaml', { extensions: gateCatalog() })).toThrowError(
    'stages.a.produces.artifact cannot be gate.md on a stage with gate.',
  );
  const free = { schema_version: 4, id: 'flow', stages: [stage('a', { produces: { artifact: 'gate.md' } })] };
  expect(() => parseWorkflowMapping(free, 'f.yaml', { extensions: gateCatalog() })).not.toThrow();
});

const view = (stages: RuleView['stages'], extra: Partial<RuleView> = {}): RuleView => ({
  schema_version: 7, completion_stage: null, complete: true, stages, ...extra,
});
const valid = <T>(value: T) => ({ state: 'valid' as const, value });
const node = (id: string, index: number, dependsOn: string[], routes: string[] = []) => ({
  id,
  index,
  has_role: valid(true),
  depends_on: valid(dependsOn),
  routes: valid(routes),
  run_when: valid(false),
  keys: {},
});

test('graph helpers: closure, completion points, and conditional reach over the view', () => {
  const graph = view([node('a', 0, []), node('b', 1, ['a']), node('c', 2, ['b'])]);
  expect([...dependencyClosure(graph, 'c')].sort()).toEqual(['a', 'b']);
  expect([...completionPoints(graph)]).toEqual(['c']);
  expect([...definiteConditionalReach(graph, 'b')].sort()).toEqual(['b', 'c']);
});

test('graph helpers use only what an unreadable field leaves provable', () => {
  const unreadable = { ...node('b', 1, []), depends_on: { state: 'invalid' as const } };
  const graph = view([node('a', 0, []), unreadable, node('c', 2, ['a'])]);
  expect(completionPoints(graph).size).toBe(0);
  expect([...definiteConditionalReach(graph, 'a')].sort()).toEqual(['a', 'c']);
});

test('a malformed key on a stage with no id is still reported next to the missing id', () => {
  const data = doc([{ role: 'developer', depends_on: [], gate: 5 }, stage('b')]);
  const result = collectWorkflowDraft(data, 'f.yaml', { extensions: gateCatalog([], false) });
  const messages = result.problems.map((item) => item.message);
  expect(messages).toContain('Missing or invalid stages.0.gate.');
  expect(result.problems.find((item) => item.message === 'Missing or invalid stages.0.gate.')?.path).toEqual(['stages', 0, 'gate']);
  expect(messages.some((message) => message.includes('id'))).toBe(true);
});

test('a malformed key on a duplicate-id stage is still reported next to the duplicate id', () => {
  const data = doc([stage('a'), stage('a', { gate: 5 })]);
  const result = collectWorkflowDraft(data, 'f.yaml', { extensions: gateCatalog([], false) });
  const messages = result.problems.map((item) => item.message);
  expect(messages).toContain('Duplicate stage id: a');
  const generic = result.problems.find((item) => item.message === 'Missing or invalid stages.a.gate.');
  expect(generic?.path).toEqual(['stages', 1, 'gate']);
});

test('a rule problem on a stage the view holds still replaces the generic issue for that key only', () => {
  const data = doc([{ role: 'developer', depends_on: [], gate: 5 }, stage('b', { gate: 6 })]);
  const result = collectWorkflowDraft(data, 'f.yaml', { extensions: gateCatalog() });
  const messages = result.problems.map((item) => item.message);
  expect(messages).toContain('stages.b.gate must be text.');
  expect(messages).not.toContain('Missing or invalid stages.b.gate.');
  expect(messages).toContain('Missing or invalid stages.0.gate.');
});
