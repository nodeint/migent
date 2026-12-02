import type { ExtensionCatalog } from '@nodeint/migent-contracts';
import { describe, expect, test } from 'vitest';

import { heldRerunLine } from '../src/commands/held-rerun.ts';

const catalog = [
  { plugin: 'alpha', reasons: { alpha_failed: 'held_rerun' }, files: { cli_label: 'alpha', report: { file: 'alpha.md' } } },
  { plugin: 'beta', reasons: { beta_failed: 'held_rerun' }, files: { cli_label: 'beta', report: { file: 'beta.md' } } },
  { plugin: 'bare', reasons: { bare_failed: 'held_rerun' } },
] as unknown as ExtensionCatalog;

describe('heldRerunLine', () => {
  test('names the declaration of the stop reason and the execution the engine selected', () => {
    const result = { stopReason: 'beta_failed', stopExecutionId: '0003-b--attempt-01', latestExecutionId: '0009-z--attempt-01' };
    expect(heldRerunLine(catalog, result)).toEqual({ label: 'beta', file: 'beta.md', executionId: '0003-b--attempt-01' });
  });

  test('competing reasons resolve by the stop reason', () => {
    const base = { stopExecutionId: '0001-a--attempt-01', latestExecutionId: '0002-b--attempt-01' };
    expect(heldRerunLine(catalog, { ...base, stopReason: 'alpha_failed' })?.label).toBe('alpha');
    expect(heldRerunLine(catalog, { ...base, stopReason: 'beta_failed' })?.label).toBe('beta');
  });

  test('a declared reason without a label or report file prints no line, not the verify line', () => {
    expect(heldRerunLine(catalog, { stopReason: 'bare_failed', stopExecutionId: '0001-a--attempt-01', latestExecutionId: '0001-a--attempt-01' })).toBeNull();
  });

  test('a declared reason without a selected execution prints no line', () => {
    expect(heldRerunLine(catalog, { stopReason: 'beta_failed', latestExecutionId: '0004-z--attempt-01' })).toBeNull();
  });

  test('core verify keeps its label and file', () => {
    expect(heldRerunLine([], { stopReason: 'verify_failed', stopExecutionId: '0001-v--attempt-01', latestExecutionId: '0002-z--attempt-01' }))
      .toEqual({ label: 'verify', file: 'verify.md', executionId: '0001-v--attempt-01' });
    expect(heldRerunLine([], { stopReason: 'verify_failed', latestExecutionId: '0001-v--attempt-01' })).toMatchObject({ executionId: '0001-v--attempt-01' });
    expect(heldRerunLine([], { stopReason: 'verify_failed', latestExecutionId: null })).toBeNull();
  });
});
