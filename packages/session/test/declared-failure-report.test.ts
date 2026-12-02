import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { ExtensionCatalog } from '@nodeint/migent-contracts';
import { afterEach, expect, test } from 'vitest';

import { createWorkflowSession } from '../src/session-records.ts';
import { SessionStore } from '../src/session-store.ts';
import { holdSessionLock, SESSION_CONFIG } from './support.ts';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const catalog: ExtensionCatalog = [{
  plugin: 'sweeper',
  version: 1,
  fields: {},
  progress_field: 'sweep',
  reasons: { sweep_held: 'held_rerun' },
  files: { names: ['sweep.md'], report: { file: 'sweep.md', pointer: 'last_report' } },
}];

/** Saves a failed execution of stage `work` under a declared report and returns its failure report. */
function failureReportOf(extra: Record<string, unknown>, files: string[]): string {
  const root = mkdtempSync(path.join(tmpdir(), 'migent-declared-report-'));
  roots.push(root);
  mkdirSync(path.join(root, '.migent', 'workflows'), { recursive: true });
  writeFileSync(path.join(root, '.migent', 'config.yaml'), SESSION_CONFIG);
  writeFileSync(path.join(root, '.migent', 'workflows', 'plan.yaml'), 'schema_version: 5\nid: plan\nstages:\n  - { id: work, role: developer }\n');
  const id = createWorkflowSession(root, 'plan', { task: 'Plan' });
  const lock = holdSessionLock(root, id);
  try {
    const store = new SessionStore(root);
    store.catalog = catalog;
    const [record, , context] = store.loadOrCreate({
      client: 'fake', model: 'model', options: {}, workspace: root, sessionId: id, stageId: 'work',
      stageAttempt: null, executionOrder: null, prompt: 'go',
    });
    for (const file of files) {
      mkdirSync(path.dirname(path.join(context.directory, file)), { recursive: true });
      writeFileSync(path.join(context.directory, file), 'report\n');
    }
    store.saveExecution(context, record, { status: 'failed', error: 'x', extra });
    return readFileSync(path.join(context.directory, 'failure.md'), 'utf8');
  } finally {
    lock.release();
  }
}

test('an existing recorded pointer links its file', () => {
  const report = failureReportOf(
    { failure_reason: 'sweep_held', sweep: { last_report: 'turns/02/sweep.md' } },
    ['turns/02/sweep.md', 'turns/01/sweep.md'],
  );
  expect(report).toContain('## Report\n\nSee [`turns/02/sweep.md`](turns/02/sweep.md).\n');
});

test('a pointer to a missing file links nothing even beside a fallback', () => {
  const report = failureReportOf(
    { failure_reason: 'sweep_held', sweep: { last_report: 'turns/02/sweep.md' } },
    ['turns/01/sweep.md'],
  );
  expect(report).not.toContain('## Report');
  expect(report).not.toContain('sweep.md');
});

test('without a pointer a declared reason links the first turn report', () => {
  const report = failureReportOf({ failure_reason: 'sweep_held' }, ['turns/01/sweep.md']);
  expect(report).toContain('## Report\n\nSee [`turns/01/sweep.md`](turns/01/sweep.md).\n');
});

test('without a pointer an undeclared reason links nothing', () => {
  expect(failureReportOf({ failure_reason: 'quota' }, ['turns/01/sweep.md'])).not.toContain('## Report');
  expect(failureReportOf({}, ['turns/01/sweep.md'])).not.toContain('## Report');
});
