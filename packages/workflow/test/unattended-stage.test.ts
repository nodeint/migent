import type { ExtensionCatalog, TObject } from '@nodeint/migent-contracts';
import { expect, test } from 'vitest';

import { collectWorkflowDraft, parseWorkflowMapping } from '../src/index.ts';

type Mapping = Record<string, unknown>;

const entry = (plugin: string, trigger: string): ExtensionCatalog[number] => ({
  plugin,
  version: 1,
  fields: { stage: { type: 'object', properties: { [trigger]: { type: 'string' } } } as unknown as TObject },
  unattended: { trigger, execution_kind: `${plugin}_run` },
});

const catalog: ExtensionCatalog = [entry('sweeper', 'sweep'), entry('other', 'scan')];
const doc = (stage: Mapping): Mapping => ({ schema_version: 8, id: 'flow', stages: [{ id: 'a', depends_on: [], ...stage }] });

test('a role-less stage with exactly one unattended trigger set parses as a non-role stage', () => {
  const workflow = parseWorkflowMapping(doc({ sweep: 'go' }), 'f.yaml', { extensions: catalog });
  expect(workflow.stages.a).toMatchObject({ kind: 'verify', role: null, verify: [], extensions: { sweeper: { sweep: 'go' } } });
});

test('a role-less stage with no trigger set says the role is required', () => {
  expect(() => parseWorkflowMapping(doc({}), 'f.yaml', { extensions: catalog })).toThrowError(/role is required/);
});

test('a role-less stage with two triggers set says the role is required', () => {
  expect(() => parseWorkflowMapping(doc({ sweep: 'go', scan: 'go' }), 'f.yaml', { extensions: catalog }))
    .toThrowError(/role is required/);
});

test('the draft path accepts an unattended stage and rejects a role-less stage with two triggers', () => {
  const good = collectWorkflowDraft(doc({ sweep: 'go' }), 'f.yaml', { extensions: catalog });
  expect(good.problems.filter((item) => item.message.includes('role is required'))).toEqual([]);
  const bad = collectWorkflowDraft(doc({ sweep: 'go', scan: 'go' }), 'f.yaml', { extensions: catalog });
  expect(bad.problems.some((item) => item.message.includes('role is required'))).toBe(true);
});
