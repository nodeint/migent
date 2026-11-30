import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { afterEach, expect, test } from 'vitest';

import { readTitleRecord, writeGeneratedTitle, writeTitleRecord } from '../src/session-title.ts';
import { tempDir } from './support.ts';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function sessionDirectory(manifestTitle: string | null = 'Task text'): string {
  const directory = tempDir('migent-title-');
  roots.push(directory);
  mkdirSync(directory, { recursive: true });
  if (manifestTitle !== null) writeFileSync(path.join(directory, 'manifest.yaml'), `title: ${JSON.stringify(manifestTitle)}\n`, 'utf8');
  return directory;
}

const originAt = (now: string) => ({ plugin: 'autotitle', invocationId: 'inv-1', now });
const NOW = '2026-01-01T00:00:00.000Z';
const LATER = '2026-01-02T00:00:00.000Z';

test('a generated title on a session without a record is written with a manifest history entry', () => {
  const directory = sessionDirectory();
  expect(writeGeneratedTitle(directory, 'Fix login', originAt(NOW))).toEqual({ applied: true, title: 'Fix login' });
  expect(readTitleRecord(directory)).toEqual({
    title: 'Fix login', updated_at: NOW, source: 'generated', plugin: 'autotitle', invocation_id: 'inv-1',
    history: [{ title: 'Task text', changed_at: NOW, source: 'manifest' }],
  });
});

test('a generated title never replaces a rename record', () => {
  const directory = sessionDirectory();
  writeTitleRecord(directory, 'Mine', NOW);
  expect(writeGeneratedTitle(directory, 'Fix login', originAt(LATER))).toEqual({ applied: false, reason: 'user_title' });
  expect(readTitleRecord(directory)?.title).toBe('Mine');
});

test('a record without source counts as a user title', () => {
  const directory = sessionDirectory();
  writeFileSync(path.join(directory, 'title.json'), JSON.stringify({ title: 'Old', updated_at: NOW, history: [] }), 'utf8');
  expect(writeGeneratedTitle(directory, 'Fix login', originAt(LATER))).toEqual({ applied: false, reason: 'user_title' });
  expect(readTitleRecord(directory)?.title).toBe('Old');
});

test('a generated title is never replaced by another generated title', () => {
  const directory = sessionDirectory();
  writeGeneratedTitle(directory, 'First', originAt(NOW));
  const before = readFileSync(path.join(directory, 'title.json'), 'utf8');
  expect(writeGeneratedTitle(directory, 'Second', originAt(LATER))).toEqual({ applied: false, reason: 'already_generated' });
  expect(readFileSync(path.join(directory, 'title.json'), 'utf8')).toBe(before);
});

test('a generated title with a line break or no text is refused and writes nothing', () => {
  const directory = sessionDirectory();
  expect(() => writeGeneratedTitle(directory, 'one\ntwo', originAt(NOW))).toThrow(/one line/);
  expect(() => writeGeneratedTitle(directory, 'trailing\n', originAt(NOW))).toThrow(/one line/);
  expect(() => writeGeneratedTitle(directory, '   ', originAt(NOW))).toThrow(/not be empty/);
  expect(readTitleRecord(directory)).toBeNull();
});

test('a rename after a generated title wins and keeps the generated title in history', () => {
  const directory = sessionDirectory();
  writeGeneratedTitle(directory, 'Generated', originAt(NOW));
  const { previousTitle } = writeTitleRecord(directory, 'Mine', LATER);
  expect(previousTitle).toBe('Generated');
  expect(readTitleRecord(directory)).toMatchObject({
    title: 'Mine',
    source: 'user',
    history: [
      { title: 'Task text', changed_at: NOW, source: 'manifest' },
      { title: 'Generated', changed_at: LATER, source: 'generated' },
    ],
  });
});

test('a first rename records the manifest title as the replaced source, and a second one records user', () => {
  const directory = sessionDirectory();
  writeTitleRecord(directory, 'One', NOW);
  writeTitleRecord(directory, 'Two', LATER);
  expect(readTitleRecord(directory)?.history).toEqual([
    { title: 'Task text', changed_at: NOW, source: 'manifest' },
    { title: 'One', changed_at: LATER, source: 'user' },
  ]);
});

test('a title file written before sources existed still parses, and its history entries have no source', () => {
  const directory = sessionDirectory();
  writeFileSync(
    path.join(directory, 'title.json'),
    JSON.stringify({ title: 'Old', updated_at: NOW, history: [{ title: 'Older', changed_at: NOW }] }),
    'utf8',
  );
  expect(readTitleRecord(directory)).toEqual({ title: 'Old', updated_at: NOW, history: [{ title: 'Older', changed_at: NOW }] });
});

test('a padded generated title is stored and returned trimmed', () => {
  const directory = sessionDirectory();
  expect(writeGeneratedTitle(directory, '  Fix login  ', originAt(NOW))).toEqual({ applied: true, title: 'Fix login' });
  expect(readTitleRecord(directory)?.title).toBe('Fix login');
});
