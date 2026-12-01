import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { ConfigurationError } from '@nodeint/migent-kernel';
import { createPreparedSession, createWorkflowSession } from '@nodeint/migent-session';
import { expect, test } from 'vitest';

import { loadFrozenWorkflow } from '../src/session-freeze.ts';
import { SessionLock } from '../src/session-lock.ts';
import { activatePreparedSession } from '../src/session-records.ts';
import { freezeSessionTask, readTaskExcerpt } from '../src/task-file.ts';
import { holdSessionLock, tempDir, writeSessionConfig } from './support.ts';

const WORKFLOW = 'schema_version: 1\nid: solo\nstages:\n  - id: work\n    role: developer\n';
const SESSION_NUMBER = /^[1-9][0-9]*$/;

function workspaceWithWorkflow(): string {
  const workspace = tempDir('migent-task-');
  const workflows = path.join(workspace, '.migent', 'workflows');
  mkdirSync(workflows, { recursive: true });
  writeFileSync(path.join(workflows, 'solo.yaml'), WORKFLOW, 'utf8');
  writeSessionConfig(workspace);
  return workspace;
}

test('a one-line task is stored in task.md', () => {
  const workspace = workspaceWithWorkflow();
  const sessionId = createWorkflowSession(workspace, 'solo', { task: 'Write a plan' });
  const taskPath = path.join(workspace, '.migent', 'sessions', sessionId, 'task.md');
  expect(readFileSync(taskPath, 'utf8')).toBe('Write a plan\n');
  const status = JSON.parse(readFileSync(path.join(workspace, '.migent', 'sessions', sessionId, 'status.json'), 'utf8')) as {
    status: string;
    task: string;
  };
  expect(status.status).toBe('active');
  expect(status.task).toBe('Write a plan');
  expect(sessionId).toMatch(SESSION_NUMBER);
  expect((status as { title?: string }).title).toBe('Write a plan');
});

test('a task with a newline is rejected before a session exists', () => {
  const workspace = workspaceWithWorkflow();
  expect(() => createWorkflowSession(workspace, 'solo', { task: 'one\ntwo' })).toThrow(ConfigurationError);
  expect(() => createWorkflowSession(workspace, 'solo', { task: 'one\ntwo' })).toThrow(/one line/);
  expect(() => createWorkflowSession(workspace, 'solo', { task: 'one\n' })).toThrow(/one line/);
  expect(() => createWorkflowSession(workspace, 'solo', { task: 'one\r' })).toThrow(/one line/);
  expect(existsSync(path.join(workspace, '.migent', 'sessions'))).toBe(false);
});

test('prepare stores a title and waits for task.md', () => {
  const workspace = workspaceWithWorkflow();
  expect(() => createPreparedSession(workspace, { title: '   ', workflowId: 'solo' })).toThrow(/must not be empty/);
  expect(() => createPreparedSession(workspace, { title: 'one\ntwo', workflowId: 'solo' })).toThrow(/one line/);
  const sessionId = createPreparedSession(workspace, { title: '  some task title  ', workflowId: 'solo' });
  expect(sessionId).toMatch(SESSION_NUMBER);
  const directory = path.join(workspace, '.migent', 'sessions', sessionId);
  expect(existsSync(path.join(directory, 'session.lock'))).toBe(false);
  expect(readFileSync(path.join(directory, 'task.md'), 'utf8')).toBe('');
  const draft = readFileSync(path.join(directory, 'workflow.yaml'), 'utf8');
  expect(draft).toContain('id: solo');
  expect(draft).toContain('role: developer');
  const createdManifest = readFileSync(path.join(directory, 'manifest.yaml'), 'utf8');
  expect(createdManifest).toContain('schema_version: 2');
  expect(createdManifest).toContain('title: "some task title"');
  expect(createdManifest).toContain(`workflow_path: .migent/sessions/${sessionId}/workflow.yaml`);
  expect(createdManifest).not.toContain('status:');
  expect(createdManifest).not.toContain('\ntask:');
  const status = JSON.parse(readFileSync(path.join(directory, 'status.json'), 'utf8')) as {
    status: string;
    title: string;
  };
  expect(status).toMatchObject({ status: 'prepared', title: 'some task title' });
  expect(status).not.toHaveProperty('task');
  const events = readFileSync(path.join(directory, 'events.jsonl'), 'utf8');
  expect(events).toContain('"event":"session.created"');
  expect(events).toContain('"v":2');
  expect(events).toContain('"title":"some task title"');
  const again = createPreparedSession(workspace, { title: 'some task title', workflowId: 'solo' });
  expect(again).toMatch(SESSION_NUMBER);
  expect(again).not.toBe(sessionId);
  expect(() => activatePreparedSession(workspace, sessionId)).toThrow(/no task.md/);
  writeFileSync(path.join(directory, 'task.md'), '   \n', 'utf8');
  expect(() => activatePreparedSession(workspace, sessionId)).toThrow(/no task.md/);
  writeFileSync(path.join(directory, 'task.md'), 'Migrate wave 3.\nNotes.\n', 'utf8');
  activatePreparedSession(workspace, sessionId);
  const active = JSON.parse(readFileSync(path.join(directory, 'status.json'), 'utf8')) as {
    status: string;
    title: string;
  };
  expect(active.status).toBe('active');
  expect(active.title).toBe('some task title');
  expect(readFileSync(path.join(directory, 'manifest.yaml'), 'utf8')).toBe(createdManifest);
  expect(existsSync(path.join(directory, 'session.lock'))).toBe(false);
});

test('an activated prepared session freezes its own workflow draft', () => {
  const workspace = workspaceWithWorkflow();
  const sessionId = createPreparedSession(workspace, { title: 'draft', workflowId: 'solo' });
  const directory = path.join(workspace, '.migent', 'sessions', sessionId);
  writeFileSync(path.join(directory, 'task.md'), 'Do the draft.\n', 'utf8');
  writeFileSync(
    path.join(directory, 'workflow.yaml'),
    'schema_version: 1\nid: solo\nstages:\n  - id: drafted\n    role: developer\n',
    'utf8',
  );
  writeFileSync(
    path.join(workspace, '.migent', 'workflows', 'solo.yaml'),
    'schema_version: 1\nid: solo\nstages:\n  - id: live\n    role: developer\n',
    'utf8',
  );
  activatePreparedSession(workspace, sessionId);
  const frozen = loadFrozenWorkflow(directory);
  expect(frozen?.stages.drafted).toBeDefined();
  expect(frozen?.stages.live).toBeUndefined();
});

test('a workflow draft may not change the session workflow id', () => {
  const workspace = workspaceWithWorkflow();
  const sessionId = createPreparedSession(workspace, { title: 'draft', workflowId: 'solo' });
  const directory = path.join(workspace, '.migent', 'sessions', sessionId);
  writeFileSync(path.join(directory, 'task.md'), 'Do the draft.\n', 'utf8');
  writeFileSync(
    path.join(directory, 'workflow.yaml'),
    'schema_version: 1\nid: renamed\nstages:\n  - id: work\n    role: developer\n',
    'utf8',
  );
  expect(() => activatePreparedSession(workspace, sessionId)).toThrow(/Do not change id in workflow.yaml/);
  expect(readFileSync(path.join(directory, 'status.json'), 'utf8')).toContain('"prepared"');
});

test('activate keeps a lock the caller already holds', () => {
  const workspace = workspaceWithWorkflow();
  const sessionId = createPreparedSession(workspace, { title: 'wave-4', workflowId: 'solo' });
  const directory = path.join(workspace, '.migent', 'sessions', sessionId);
  writeFileSync(path.join(directory, 'task.md'), 'Migrate wave 4.\n', 'utf8');
  const lock = SessionLock.acquire(directory);
  try {
    activatePreparedSession(workspace, sessionId);
    lock.assertHeld();
  } finally {
    lock.release();
  }
  expect(existsSync(path.join(directory, 'session.lock'))).toBe(false);
  const active = JSON.parse(readFileSync(path.join(directory, 'status.json'), 'utf8')) as { status: string };
  expect(active.status).toBe('active');
});

test('the first dispatch freezes task.md and a later edit fails', () => {
  const workspace = workspaceWithWorkflow();
  const sessionId = createWorkflowSession(workspace, 'solo', { task: 'Write a plan' });
  holdSessionLock(workspace, sessionId);
  const directory = path.join(workspace, '.migent', 'sessions', sessionId);
  const frozen = freezeSessionTask(workspace, sessionId);
  expect(frozen.taskFile).toBe(path.join(directory, 'task.md'));
  const status = JSON.parse(readFileSync(path.join(directory, 'status.json'), 'utf8')) as { task_sha256?: string };
  expect(status.task_sha256).toMatch(/^[a-f0-9]{64}$/);
  writeFileSync(path.join(directory, 'task.md'), 'Changed\n', 'utf8');
  expect(() => freezeSessionTask(workspace, sessionId)).toThrow(/changed after the first stage/);
});

test('whitespace after the first dispatch is a changed task', () => {
  const workspace = workspaceWithWorkflow();
  const sessionId = createWorkflowSession(workspace, 'solo', { task: 'Write a plan' });
  holdSessionLock(workspace, sessionId);
  const taskPath = path.join(workspace, '.migent', 'sessions', sessionId, 'task.md');
  freezeSessionTask(workspace, sessionId);
  writeFileSync(taskPath, ' \n', 'utf8');
  expect(() => freezeSessionTask(workspace, sessionId)).toThrow(/changed after the first stage/);
});

test('an activated prepared session does not invent task.md from its id', () => {
  const workspace = workspaceWithWorkflow();
  const sessionId = createPreparedSession(workspace, { title: 'wave-3', workflowId: 'solo' });
  const directory = path.join(workspace, '.migent', 'sessions', sessionId);
  const taskPath = path.join(directory, 'task.md');
  writeFileSync(taskPath, 'Real body\n', 'utf8');
  holdSessionLock(workspace, sessionId);
  activatePreparedSession(workspace, sessionId);
  unlinkSync(taskPath);
  expect(() => freezeSessionTask(workspace, sessionId)).toThrow(/no task.md/);
  expect(existsSync(taskPath)).toBe(false);
});

test('an older session gains task.md from its stored task', () => {
  const workspace = workspaceWithWorkflow();
  const sessionId = createWorkflowSession(workspace, 'solo', { task: 'Write a plan' });
  holdSessionLock(workspace, sessionId);
  const directory = path.join(workspace, '.migent', 'sessions', sessionId);
  const taskPath = path.join(directory, 'task.md');
  unlinkSync(taskPath);
  const frozen = freezeSessionTask(workspace, sessionId);
  expect(readFileSync(frozen.taskFile, 'utf8')).toBe('Write a plan\n');
});

test('readTaskExcerpt trims first, cuts at 2,000 characters, and returns null for a missing or blank file', () => {
  const workspace = workspaceWithWorkflow();
  const sessionId = createPreparedSession(workspace, { title: null, workflowId: 'solo' });
  expect(readTaskExcerpt(workspace, sessionId)).toBeNull();
  const taskPath = path.join(workspace, '.migent', 'sessions', sessionId, 'task.md');
  writeFileSync(taskPath, `${' \n'.repeat(1500)}real task\n`, 'utf8');
  expect(readTaskExcerpt(workspace, sessionId)).toBe('real task');
  writeFileSync(taskPath, 'a'.repeat(3000), 'utf8');
  expect(readTaskExcerpt(workspace, sessionId)).toBe('a'.repeat(2000));
  unlinkSync(taskPath);
  expect(readTaskExcerpt(workspace, sessionId)).toBeNull();
  mkdirSync(taskPath);
  expect(readTaskExcerpt(workspace, sessionId)).toBeNull();
});
