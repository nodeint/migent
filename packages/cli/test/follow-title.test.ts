import { createWorkflowSession, SessionStore } from '@nodeint/migent-session';
import { afterEach, expect, test } from 'vitest';

import { followSession } from '../src/commands/watch.ts';
import { printWatchEvent } from '../src/display.ts';
import { capture, removeWorkspace, writeFakeWorkflowWorkspace } from './support.ts';

const workspaces: string[] = [];
afterEach(() => {
  for (const workspace of workspaces.splice(0)) removeWorkspace(workspace);
});

test('an applied title decision prints the generated title on the live follow line', async () => {
  const result = await capture(() => printWatchEvent({
    v: 2,
    event: 'plugin.decision',
    timestamp: '2026-10-19T00:00:00Z',
    summary: 'title: Fix login',
    data: { plugin: 'autotitle', invocation_id: 'inv', proposed: [], results: [] },
  }));
  expect(result.stdout).toBe('2026-10-19 00:00:00+00:00 plugin.decision autotitle · title: Fix login\n');
});

test('a follow that attaches after the title was applied prints the generated title in its snapshot', async () => {
  const workspace = writeFakeWorkflowWorkspace({
    plan: 'schema_version: 8\nid: plan\nstages:\n  - { id: draft, role: planner }\n',
  });
  workspaces.push(workspace);
  const sessionId = createWorkflowSession(workspace, 'plan', { task: 'Write a plan' });
  new SessionStore(workspace).applyGeneratedTitle(sessionId, 'Plan the login fix', { plugin: 'autotitle', invocationId: 'inv' });
  const result = await capture(() => followSession(workspace, sessionId, { once: true }));
  expect(result.stdout).toMatch(/title\s+Plan the login fix/);
});
