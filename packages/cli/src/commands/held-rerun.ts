import type { ExtensionCatalog } from '@nodeint/migent-contracts';
import type { ExecuteResult } from '@nodeint/migent-engine';

/**
 * The label, report file, and execution of a `held_rerun` stop. The engine names the execution it selected for the
 * stop, so the line never points at another failure with the same reason. A declared reason prints only when its
 * entry has both a CLI label and a report file. The built-in verify line is reserved for the core `verify_failed`.
 */
export function heldRerunLine(
  catalog: ExtensionCatalog,
  result: Pick<ExecuteResult, 'stopReason' | 'stopExecutionId' | 'latestExecutionId'>,
): { label: string; file: string; executionId: string } | null {
  const { stopReason } = result;
  const entry = catalog.find((item) => item.reasons?.[stopReason] === 'held_rerun');
  if (entry !== undefined) {
    const label = entry.files?.cli_label;
    const file = entry.files?.report?.file;
    const executionId = result.stopExecutionId;
    return label === undefined || file === undefined || executionId === undefined ? null : { label, file, executionId };
  }
  if (stopReason !== 'verify_failed') return null;
  const executionId = result.stopExecutionId ?? result.latestExecutionId;
  return executionId ? { label: 'verify', file: 'verify.md', executionId } : null;
}
