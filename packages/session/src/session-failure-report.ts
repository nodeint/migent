import { existsSync } from 'node:fs';
import path from 'node:path';

import type { ExtensionCatalog, PluginExtension } from '@nodeint/migent-contracts';
import { legacyClientOf, renderProviderDiagnostics, VERIFY_EXHAUSTED, VERIFY_FAILED, writeFileAtomic } from '@nodeint/migent-kernel';
import { isRecord } from '@nodeint/migent-workflow';

import { DIAGNOSTICS_FILENAME, type ExecutionContext,FAILURE_FILENAME } from './session-store-types.js';
import { readJsonObject, textField } from './session-store-util.js';

/**
 * A readable report beside a failed execution. It keeps errors out of response.md,
 * which holds only what the provider returned.
 */
export function writeFailureReport(
  context: ExecutionContext,
  metadata: Record<string, unknown>,
  detail: { error: string | null; catalog: ExtensionCatalog },
): void {
  const { error, catalog } = detail;
  const failureReason = textField(metadata.failure_reason);
  const lines = [
    '# Execution failed',
    '',
    ...headerLines(context, metadata, failureReason),
    '',
    '## Error',
    '',
    '```text',
    error === null ? 'No error message was recorded.' : error,
    '```',
    ...diagnosticsLines(context.directory, metadata, failureReason),
  ];
  const linked = declaredReport(context.directory, { metadata, failureReason }, catalog);
  if (linked !== null) {
    lines.push('', `## ${linked.heading}`, '', `See [\`${linked.file}\`](${linked.file}).`);
  }
  writeFileAtomic(path.join(context.directory, FAILURE_FILENAME), `${lines.join('\n')}\n`);
}

function headerLines(
  context: ExecutionContext,
  metadata: Record<string, unknown>,
  failureReason: string | null,
): string[] {
  const stageId = textField(metadata.stage_id) ?? 'agent';
  const attempt = typeof metadata.stage_attempt === 'number' ? metadata.stage_attempt : null;
  const client = textField(metadata.client) ?? legacyClientOf(textField(metadata.provider));
  const model = textField(metadata.model);
  const lines = [
    `- Session: \`${context.sessionId}\``,
    `- Execution: \`${context.executionId}\``,
    `- Stage: \`${stageId}\`${attempt === null ? '' : ` (attempt ${attempt})`}`,
  ];
  if (metadata.kind === 'verify') lines.push('- Kind: verify-only');
  if (client !== null || model !== null) {
    lines.push(`- Client: \`${client ?? 'unknown'}/${model ?? 'unknown'}\``);
  }
  if (failureReason !== null) lines.push(`- Failure reason: \`${failureReason}\``);
  if (failureReason === 'quota') lines.push(...quotaLines(metadata));
  if (typeof metadata.completed_at === 'string') lines.push(`- Completed at: ${metadata.completed_at}`);
  return lines;
}

function quotaLines(metadata: Record<string, unknown>): string[] {
  const lines: string[] = [];
  const resetAt = textField(metadata.retry_at);
  const window = textField(metadata.quota_window);
  if (resetAt !== null) lines.push(`- Quota resets at: ${resetAt}`);
  if (window !== null) lines.push(`- Quota window: \`${window}\``);
  return lines;
}

function diagnosticsLines(
  directory: string,
  metadata: Record<string, unknown>,
  failureReason: string | null,
): string[] {
  const diagnostics = readDiagnostics(directory);
  if (diagnostics !== null) {
    return [
      '',
      ...renderProviderDiagnostics({
        diagnostics,
        finalTurn: typeof metadata.final_turn === 'number' ? metadata.final_turn : null,
        failureReason,
        link: DIAGNOSTICS_FILENAME,
      }),
    ];
  }
  if (existsSync(path.join(directory, DIAGNOSTICS_FILENAME))) {
    return ['', '## Diagnostics', '', `See [\`${DIAGNOSTICS_FILENAME}\`](${DIAGNOSTICS_FILENAME}).`];
  }
  return [];
}

function readDiagnostics(directory: string): Record<string, unknown> | null {
  try {
    return readJsonObject(path.join(directory, DIAGNOSTICS_FILENAME));
  } catch {
    return null;
  }
}

/** The declared report of a failed execution: the recorded pointer's file when it exists, else the reason's default. */
function declaredReport(
  directory: string,
  failure: { metadata: Record<string, unknown>; failureReason: string | null },
  catalog: ExtensionCatalog,
): { heading: string; file: string } | null {
  const { metadata, failureReason } = failure;
  for (const entry of catalog) {
    const report = entry.files?.report;
    if (report === undefined) continue;
    const found = reportFile(directory, failure, { entry, report });
    if (found !== null) return { heading: 'Report', file: found };
    if (recordedPointer(metadata, entry, report.pointer) !== null) return null;
  }
  // The core verify path, until the verification plugin declares its own report.
  const core = coreVerifyReport(directory, metadata, failureReason);
  return core === null ? null : { heading: 'Verify', file: core };
}

function coreVerifyReport(
  directory: string,
  metadata: Record<string, unknown>,
  failureReason: string | null,
): string | null {
  const verify = isRecord(metadata.verify) ? metadata.verify : null;
  const recorded = verify !== null && typeof verify.last_report === 'string' && verify.last_report !== ''
    ? verify.last_report : null;
  if (recorded !== null) return existsSync(path.join(directory, recorded)) ? recorded : null;
  if (failureReason !== VERIFY_EXHAUSTED && failureReason !== VERIFY_FAILED) return null;
  return existsSync(path.join(directory, 'turns/01/verify.md')) ? 'turns/01/verify.md' : null;
}

/** The value at a dotted pointer under the entry's progress field, when it is a non-empty string. */
function recordedPointer(
  metadata: Record<string, unknown>,
  entry: PluginExtension,
  pointer: string,
): string | null {
  let value: unknown = entry.progress_field === undefined ? undefined : metadata[entry.progress_field];
  for (const part of pointer.split('.')) value = isRecord(value) ? value[part] : undefined;
  return typeof value === 'string' && value !== '' ? value : null;
}

function reportFile(
  directory: string,
  failure: { metadata: Record<string, unknown>; failureReason: string | null },
  declared: { entry: PluginExtension; report: { file: string; pointer: string } },
): string | null {
  const { metadata, failureReason } = failure;
  const { entry, report } = declared;
  const recorded = recordedPointer(metadata, entry, report.pointer);
  if (recorded !== null) return existsSync(path.join(directory, recorded)) ? recorded : null;
  if (failureReason === null || !Object.hasOwn(entry.reasons ?? {}, failureReason)) return null;
  const fallback = `turns/01/${report.file}`;
  return existsSync(path.join(directory, fallback)) ? fallback : null;
}
