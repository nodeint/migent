import { expect, test } from 'vitest';

import { collectWorkflowDraft, parseWorkflowMapping } from '../src/index.ts';

type Mapping = Record<string, unknown>;

const stage = (id: string, extra: Mapping = {}): Mapping => ({ id, role: 'developer', depends_on: [], ...extra });
const draft = (stages: unknown[], version = 4): Mapping => ({ schema_version: version, id: 'build', stages });

interface Expected {
  strict: string;
  draft: { message: string; path: (string | number)[]; code: string }[];
}

const at = (message: string, path: (string | number)[], code: string): Expected['draft'][number] => ({ message, path, code });
const same = (message: string, path: (string | number)[], code: string): Expected => ({
  strict: message,
  draft: [at(message, path, code)],
});

const SKIP = [stage('a', { run_when: { changed_paths: ['docs/**'] } }), stage('b', { verify: ['t'], depends_on: ['a'] })];
const SKIPPED = 'stages.b.verify is reached through run_when stage a; a skip would bypass this verify.';
const BYPASS = 'stages.a.verify is not on every path to complete: b does not depend on a.';

// Pins AC5: every verify diagnostic keeps message, path, and code on the strict and the draft path.
const CASES: [string, Mapping, Expected][] = [
  ['an empty verify list', draft([stage('a', { verify: [] })]), same('stages.a.verify must not be empty.', ['stages', 0, 'verify'], 'invalid-verify')],
  ['a non-string verify item', draft([stage('a', { verify: [1] })]), same('Missing or invalid stages.a.verify item.', ['stages', 0, 'verify'], 'invalid-value')],
  ['an empty verify item', draft([stage('a', { verify: [''] })]), same('Missing or invalid stages.a.verify item.', ['stages', 0, 'verify'], 'invalid-value')],
  ['a multi-line verify item', draft([stage('a', { verify: ['a\nb'] })]), same('stages.a.verify items must be one shell line.', ['stages', 0, 'verify'], 'invalid-verify')],
  ['max_verify without verify', draft([stage('a', { max_verify: 2 })]), same('stages.a.max_verify requires verify.', ['stages', 0, 'max_verify'], 'invalid-verify')],
  ['verify_timeout without verify', draft([stage('a', { verify_timeout: 5 })]), same('stages.a.verify_timeout requires verify.', ['stages', 0, 'verify_timeout'], 'invalid-verify')],
  ['a zero max_verify', draft([stage('a', { verify: ['t'], max_verify: 0 })]), same('stages.a.max_verify must be an integer of at least 1.', ['stages', 0, 'max_verify'], 'invalid-value')],
  ['a zero verify_timeout', draft([stage('a', { verify: ['t'], verify_timeout: 0 })]), same('stages.a.verify_timeout must be an integer of at least 1.', ['stages', 0, 'verify_timeout'], 'invalid-value')],
  ['run_when beside verify', draft([stage('a', { verify: ['t'], run_when: { changed_paths: ['docs/**'] } })]), same('stages.a.run_when cannot be combined with verify.', ['stages', 0, 'run_when'], 'invalid-verify')],
  ['max_verify on a verify-only stage', draft([{ id: 'a', depends_on: [], verify: ['t'], max_verify: 2 }]), same('stages.a.max_verify requires a role.', ['stages', 0, 'max_verify'], 'invalid-verify')],
  ['a verify stage reached through a run_when skip', draft(SKIP), same(SKIPPED, ['stages', 1, 'verify'], 'invalid-value')],
  [
    'a run_when skip beside an unrelated invalid field',
    draft([...SKIP, stage('c', { ask: 'bot' })]),
    {
      strict: 'stages.c.ask must be human or never.',
      draft: [
        at('stages.c.ask must be human or never.', ['stages', 2, 'ask'], 'workflow-invalid'),
        at(SKIPPED, ['stages', 1, 'verify'], 'invalid-value'),
        at('stages.b.verify is not on every path to complete: c does not depend on b.', ['stages', 1, 'verify'], 'invalid-value'),
      ],
    },
  ],
  ['a role-less stage without verify', draft([{ id: 'a', depends_on: [] }]), same('stages.a.role is required.', ['stages', 0, 'role'], 'missing-required')],
  ['a role-less verify stage before schema 2', { schema_version: 1, id: 'b', stages: [{ id: 'a', verify: ['t'] }] }, same('stages.a.role is required.', ['stages', 0, 'role'], 'missing-required')],
  [
    'an artifact file named verify.md',
    { schema_version: 8, id: 'b', artifacts: { r: { file: 'verify.md' } }, stages: [stage('a', { artifacts: ['r'] })] },
    {
      strict: 'artifacts.r.file cannot be verify.md.',
      draft: [
        at('artifacts.r.file cannot be verify.md.', ['artifacts', 'r', 'file'], 'invalid-artifact'),
        at('stages.a.artifacts[0]: unknown artifact r.', ['stages', 0, 'artifacts', 0], 'invalid-artifact'),
      ],
    },
  ],
  [
    'a legacy produces of verify.md beside verify',
    draft([stage('a', { produces: { artifact: 'verify.md' }, verify: ['t'] })]),
    same('stages.a.produces.artifact cannot be verify.md on a stage with verify.', ['stages', 0, 'produces', 'artifact'], 'invalid-artifact'),
  ],
  ['a verify stage that a sibling bypasses', draft([stage('a', { verify: ['t'] }), stage('b')]), same(BYPASS, ['stages', 0, 'verify'], 'invalid-value')],
  [
    'a bypass beside an unrelated invalid field',
    draft([stage('a', { verify: ['t'] }), stage('b', { ask: 'bot' })]),
    {
      strict: 'stages.b.ask must be human or never.',
      draft: [at('stages.b.ask must be human or never.', ['stages', 1, 'ask'], 'workflow-invalid'), at(BYPASS, ['stages', 0, 'verify'], 'invalid-value')],
    },
  ],
  [
    'max_verify without verify beside an unrelated invalid field',
    draft([stage('a', { max_verify: 2, ask: 'bot' })]),
    {
      strict: 'stages.a.ask must be human or never.',
      draft: [at('stages.a.ask must be human or never.', ['stages', 0, 'ask'], 'workflow-invalid'), at('stages.a.max_verify requires verify.', ['stages', 0, 'max_verify'], 'invalid-verify')],
    },
  ],
  [
    'limits beside an unreadable verify',
    draft([{ id: 'a', depends_on: [], verify: 5, max_verify: 0 }]),
    {
      strict: 'Missing or invalid stages.a.verify item.',
      draft: [
        at('Missing or invalid stages.a.verify item.', ['stages', 0, 'verify'], 'invalid-value'),
        at('stages.a.role is required.', ['stages', 0, 'role'], 'missing-required'),
        at('stages.a.max_verify must be an integer of at least 1.', ['stages', 0, 'max_verify'], 'invalid-value'),
      ],
    },
  ],
];

test.each(CASES)('%s keeps its strict message', (_name, candidate, expected) => {
  expect(() => parseWorkflowMapping(candidate, 'b.yaml')).toThrow(expected.strict);
});

test.each(CASES)('%s keeps its draft message, path, and code', (_name, candidate, expected) => {
  const { problems } = collectWorkflowDraft(candidate, 'b.yaml');
  expect(problems.map((item) => ({ message: item.message, path: item.path, code: item.code }))).toEqual(expected.draft);
});

test('a legacy produces of verify.md without verify loads', () => {
  expect(() => parseWorkflowMapping(draft([stage('a', { produces: { artifact: 'verify.md' } })]), 'b.yaml')).not.toThrow();
});

// A schema 2 workflow with an independent verify stage, an ordinary leaf, and a later stage routing to complete.
const MIXED = [
  stage('a', { verify: ['t'] }),
  stage('b'),
  stage('c', { decision: { values: ['ok'], routes: { ok: 'complete' } } }),
];

test('the strict parser names the first bypass in stage order, an ordinary leaf before a later router', () => {
  expect(() => parseWorkflowMapping(draft(MIXED, 2), 'f.yaml')).toThrowError(
    'stages.a.verify is not on every path to complete: b does not depend on a.',
  );
});

test('the draft collector names the explicit router before the leaf', () => {
  const result = collectWorkflowDraft(draft(MIXED, 2), 'f.yaml');
  const bypass = result.problems.filter((item) => item.message.includes('is not on every path to complete'));
  expect(bypass.map((item) => item.message)).toEqual([
    'stages.a.verify is not on every path to complete: c does not depend on a.',
    'stages.a.verify is not on every path to complete: b does not depend on a.',
  ]);
});
