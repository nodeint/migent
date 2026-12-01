import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, expect, test } from 'vitest';

import { createWorkflowSession } from '../src/session-records.ts';
import { SessionStore } from '../src/session-store.ts';
import { holdSessionLock, SESSION_CONFIG } from './support.ts';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Saves a failed execution of stage `work` with the given extra fields and returns its failure report. */
function failureReportOf(extra: Record<string, unknown>, files: string[]): string {
  const root = mkdtempSync(path.join(tmpdir(), 'migent-verify-report-'));
  roots.push(root);
  mkdirSync(path.join(root, '.migent', 'workflows'), { recursive: true });
  writeFileSync(path.join(root, '.migent', 'config.yaml'), SESSION_CONFIG);
  writeFileSync(path.join(root, '.migent', 'workflows', 'plan.yaml'), 'schema_version: 5\nid: plan\nstages:\n  - { id: work, role: developer }\n');
  const id = createWorkflowSession(root, 'plan', { task: 'Plan' });
  const lock = holdSessionLock(root, id);
  try {
    const store = new SessionStore(root);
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

// Pins AC1: a recorded pointer wins, so a missing pointed-to file links nothing even beside a first-turn report.
test('a recorded report pointer to a missing file links no verify report', () => {
  const report = failureReportOf(
    { failure_reason: 'verify_exhausted', verify: { last_report: 'turns/02/verify.md' } },
    ['turns/01/verify.md'],
  );
  expect(report).not.toContain('## Verify');
});

// Pins AC1: without a pointer, a declared reason links the first turn's report.
test('no report pointer and a verify reason link the first turn report', () => {
  const report = failureReportOf({ failure_reason: 'verify_exhausted' }, ['turns/01/verify.md']);
  expect(report).toContain('## Verify\n\nSee [`turns/01/verify.md`](turns/01/verify.md).\n');
});

// Pins AC1: the first-turn fallback is for the declared reasons only.
test('no report pointer and another reason link no verify report', () => {
  expect(failureReportOf({ failure_reason: 'quota' }, ['turns/01/verify.md'])).not.toContain('## Verify');
});
