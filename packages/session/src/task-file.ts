import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { writeFileAtomic } from '@nodeint/migent-kernel';
import { ConfigurationError } from '@nodeint/migent-kernel';
import { MIGENT_DIRNAME, SESSIONS_DIRNAME, utcNow } from '@nodeint/migent-kernel';

import { sessionEventLog } from './event-log.js';
import { corruptStatusMessage, readStatusFileState } from './query.js';

const TASK_FILENAME = 'task.md';

export function assertSingleLineTask(task: string): void {
  if (task.includes('\n') || task.includes('\r')) {
    throw new ConfigurationError(
      'Task must be one line. For a longer task, run migent session prepare <title> --workflow <workflow> and write task.md.',
    );
  }
}

function sessionTaskDirectory(workspace: string, sessionId: string): string {
  return path.join(workspace, MIGENT_DIRNAME, SESSIONS_DIRNAME, sessionId);
}

export function taskFilePath(workspace: string, sessionId: string): string {
  return path.join(sessionTaskDirectory(workspace, sessionId), TASK_FILENAME);
}

export function relativeTaskPath(sessionId: string): string {
  return `.migent/sessions/${sessionId}/task.md`;
}

export function writeTaskFile(filePath: string, task: string): void {
  const body = task.endsWith('\n') ? task : `${task}\n`;
  writeFileAtomic(filePath, body);
}

function emptyTaskMessage(sessionId: string): string {
  return `Session ${sessionId} has no task.md or it is empty. Write ${relativeTaskPath(sessionId)} before starting.`;
}

/** Write a missing task.md from the recorded task label, before the first dispatch only. */
function materializeTask(
  filePath: string,
  session: { sessionId: string; status: Record<string, unknown>; storedHash: string },
): string | null {
  const { sessionId, status, storedHash } = session;
  if (storedHash !== '') {
    throw new ConfigurationError(`Session ${sessionId} is missing task.md.`);
  }
  const fallback = typeof status.task === 'string' ? status.task : '';
  // A prepared session has no task label. An empty label is not a body.
  // A label equal to the session id is the placeholder written by an older Migent.
  if (fallback.trim() === '' || fallback === sessionId) {
    throw new ConfigurationError(emptyTaskMessage(sessionId));
  }
  writeTaskFile(filePath, fallback);
  return readTask(filePath);
}

/** Materialize a missing task.md, then reject a body that differs from the first dispatch. */
export function freezeSessionTask(
  workspace: string,
  sessionId: string,
): { taskFile: string; sessionDirectory: string } {
  const sessionDirectory = sessionTaskDirectory(workspace, sessionId);
  const statusPath = path.join(sessionDirectory, 'status.json');
  const status = readStatus(statusPath);
  if (status.status === 'prepared') {
    throw new ConfigurationError(
      `Session ${sessionId} is prepared. Run: ${preparedRunHint(sessionId)}`,
    );
  }
  const filePath = taskFilePath(workspace, sessionId);
  const storedHash = typeof status.task_sha256 === 'string' ? status.task_sha256 : '';
  const text = readTask(filePath) ?? materializeTask(filePath, { sessionId, status, storedHash });
  if (text === null || (storedHash === '' && text.trim() === '')) {
    throw new ConfigurationError(emptyTaskMessage(sessionId));
  }
  const hash = createHash('sha256').update(text, 'utf8').digest('hex');
  if (storedHash === '') {
    sessionEventLog.record(sessionDirectory, {
      event: 'task.frozen',
      timestamp: utcNow(),
      data: { sha256: hash },
    });
    sessionEventLog.commit(workspace, sessionDirectory);
  } else if (storedHash !== hash) {
    throw new ConfigurationError(`Session ${sessionId} task.md changed after the first stage was dispatched.`);
  }
  return { taskFile: filePath, sessionDirectory };
}

export function requireTaskBody(workspace: string, sessionId: string): void {
  const text = readTask(taskFilePath(workspace, sessionId));
  if (text === null || text.trim() === '') {
    throw new ConfigurationError(
      `Session ${sessionId} has no task.md or it is empty. Write ${relativeTaskPath(sessionId)} before starting.`,
    );
  }
}

const TASK_EXCERPT_LIMIT = 2000;

/** The trimmed start of task.md, at most 2,000 characters. Null when missing, unreadable, or blank. Never throws. */
export function readTaskExcerpt(workspace: string, sessionId: string): string | null {
  try {
    const text = readTask(taskFilePath(workspace, sessionId))?.trim() ?? '';
    return text === '' ? null : text.slice(0, TASK_EXCERPT_LIMIT);
  } catch {
    return null;
  }
}

function readTask(filePath: string): string | null {
  if (!existsSync(filePath)) return null;
  return readFileSync(filePath, 'utf8');
}

function preparedRunHint(sessionId: string): string {
  return `migent session run --session ${sessionId}`;
}

function readStatus(filePath: string): Record<string, unknown> {
  const read = readStatusFileState(filePath);
  if (read.state === 'corrupt') throw new ConfigurationError(corruptStatusMessage(filePath));
  return read.status;
}
