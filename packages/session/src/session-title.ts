import { readFileSync } from 'node:fs';
import path from 'node:path';

import { writeJsonAtomic } from '@nodeint/migent-kernel';
import { ConfigurationError } from '@nodeint/migent-kernel';
import { withFileLockSync } from '@nodeint/migent-kernel';
import { isRecord, parseYamlDocument } from '@nodeint/migent-workflow';

/**
 * Leaf module: owns a session's display title. It imports no session, fold, query, or lock module,
 * so the fold, the readers, and the store can all depend on it.
 */
const TITLE_FILENAME = 'title.json';

/** Who set a title. `manifest` is the creation title in manifest.yaml, which has no record. */
type TitleSource = 'user' | 'generated' | 'manifest';

interface TitleHistoryEntry {
  title: string;
  changed_at: string;
  /** The source of the replaced title. Missing on entries written before sources were recorded. */
  source?: TitleSource;
}

export interface TitleRecord {
  title: string;
  updated_at: string;
  history: TitleHistoryEntry[];
  /** A record without `source` reads as `user`. */
  source?: 'user' | 'generated';
  plugin?: string;
  invocation_id?: string;
}

export type GeneratedTitleResult = { applied: true; title: string } | { applied: false; reason: 'user_title' | 'already_generated' };

export function assertSessionTitle(title: string): void {
  if (title.includes('\n') || title.includes('\r')) {
    throw new ConfigurationError('Session title must be one line.');
  }
  if (title.trim() === '') throw new ConfigurationError('Session title must not be empty.');
}

/** Rename validation: line breaks are rejected on the raw input, then the title is trimmed. */
export function normalizeRenameTitle(raw: string): string {
  if (raw.includes('\n') || raw.includes('\r')) {
    throw new ConfigurationError('Session title must be one line.');
  }
  const title = raw.trim();
  if (title === '') throw new ConfigurationError('Session title must not be empty.');
  return title;
}

function titlePath(sessionDirectory: string): string {
  return path.join(sessionDirectory, TITLE_FILENAME);
}

function isTitleSource(value: unknown): value is TitleSource {
  return value === 'user' || value === 'generated' || value === 'manifest';
}

function parseRecord(text: string): TitleRecord | null {
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(payload)) return null;
  if (typeof payload.title !== 'string' || payload.title.trim() === '') return null;
  if (payload.title.includes('\n') || payload.title.includes('\r')) return null;
  const history = Array.isArray(payload.history)
    ? payload.history.flatMap((entry): TitleHistoryEntry[] => {
        if (!isRecord(entry) || typeof entry.title !== 'string' || typeof entry.changed_at !== 'string') return [];
        const source = isTitleSource(entry.source) ? { source: entry.source } : {};
        return [{ title: entry.title, changed_at: entry.changed_at, ...source }];
      })
    : [];
  return {
    title: payload.title,
    updated_at: typeof payload.updated_at === 'string' ? payload.updated_at : '',
    history,
    ...(payload.source === 'generated' || payload.source === 'user' ? { source: payload.source } : {}),
    ...(typeof payload.plugin === 'string' ? { plugin: payload.plugin } : {}),
    ...(typeof payload.invocation_id === 'string' ? { invocation_id: payload.invocation_id } : {}),
  };
}

/** The title record, or null when it is missing, unreadable, or invalid. */
export function readTitleRecord(sessionDirectory: string): TitleRecord | null {
  try {
    return parseRecord(readFileSync(titlePath(sessionDirectory), 'utf8'));
  } catch {
    return null;
  }
}

/** The creation title in manifest.yaml, or null. Never throws. */
function readManifestTitle(sessionDirectory: string): string | null {
  try {
    const parsed = parseYamlDocument(readFileSync(path.join(sessionDirectory, 'manifest.yaml'), 'utf8'));
    return isRecord(parsed) && typeof parsed.title === 'string' && parsed.title !== '' ? parsed.title : null;
  } catch {
    return null;
  }
}

/** Record, then manifest, then null. Callers fall back to the session id. */
export function effectiveTitleFrom(record: TitleRecord | null, manifestTitle: string | null): string | null {
  return record?.title ?? manifestTitle ?? null;
}

export function effectiveTitle(sessionDirectory: string): string | null {
  return effectiveTitleFrom(readTitleRecord(sessionDirectory), readManifestTitle(sessionDirectory));
}

/** A copy of `status` whose `title` is the effective title, or has no `title` when there is none. */
export function overlayTitle(
  status: Readonly<Record<string, unknown>>,
  sessionDirectory: string,
): Record<string, unknown> {
  const title = effectiveTitle(sessionDirectory);
  if (title !== null) return { ...status, title };
  return Object.fromEntries(Object.entries(status).filter(([key]) => key !== 'title'));
}

/**
 * Write the title record under a short per-file lock, never the session lock. The previous title is
 * read inside the lock, so concurrent renames report the predecessor they really replaced.
 */
export function writeTitleRecord(
  sessionDirectory: string,
  title: string,
  now: string,
): { previousTitle: string | null } {
  const file = titlePath(sessionDirectory);
  return withFileLockSync(file, () => {
    const existing = readTitleRecord(sessionDirectory);
    const previousTitle = effectiveTitleFrom(existing, readManifestTitle(sessionDirectory));
    const history = [...(existing?.history ?? [])];
    if (previousTitle !== null) {
      history.push({ title: previousTitle, changed_at: now, source: existing === null ? 'manifest' : (existing.source ?? 'user') });
    }
    writeJsonAtomic(file, { title, updated_at: now, history, source: 'user' } satisfies TitleRecord);
    return { previousTitle };
  });
}

/**
 * Write a generated title under the same per-file lock as a rename. Any valid record, user or generated,
 * wins: nothing is written and the reason is returned. A line break or blank title throws, and the stored
 * title is trimmed like a rename.
 */
export function writeGeneratedTitle(
  sessionDirectory: string,
  title: string,
  origin: { plugin: string; invocationId: string; now: string },
): GeneratedTitleResult {
  const { now } = origin;
  const file = titlePath(sessionDirectory);
  return withFileLockSync(file, () => {
    const existing = readTitleRecord(sessionDirectory);
    if (existing !== null) {
      return { applied: false, reason: existing.source === 'generated' ? 'already_generated' : 'user_title' };
    }
    const normalized = normalizeRenameTitle(title);
    const manifestTitle = readManifestTitle(sessionDirectory);
    const history: TitleHistoryEntry[] = manifestTitle === null ? [] : [{ title: manifestTitle, changed_at: now, source: 'manifest' }];
    writeJsonAtomic(file, {
      title: normalized, updated_at: now, history, source: 'generated', plugin: origin.plugin, invocation_id: origin.invocationId,
    } satisfies TitleRecord);
    return { applied: true, title: normalized };
  });
}
