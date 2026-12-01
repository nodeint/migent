import path from 'node:path';

import type { ExtensionCatalog } from '@nodeint/migent-contracts';
import { ConfigurationError } from '@nodeint/migent-kernel';
import { loadNamedWorkflow, loadWorkflowDocument, type WorkflowDocument } from '@nodeint/migent-workflow';

/** Where a session's live workflow is read from: its file path, else its workflow id. */
export interface LiveWorkflowSource {
  readonly workflowPath: string | null;
  readonly workflowId: string | null;
}

/** A workflow path in a manifest is relative to the workspace unless it is absolute. */
export function workflowFile(workspace: string, workflowPath: string): string {
  return path.isAbsolute(workflowPath) ? workflowPath : path.join(workspace, workflowPath);
}

/**
 * The live workflow named by the session. A missing or invalid file throws. `extensions` is the catalog the
 * workflow is parsed against; it defaults to `PLUGIN_EXTENSIONS`.
 */
export function requireLiveWorkflow(
  workspace: string,
  source: LiveWorkflowSource,
  options: { readonly extensions?: ExtensionCatalog } = {},
): WorkflowDocument {
  const { workflowPath, workflowId } = source;
  const load = options.extensions === undefined ? {} : { extensions: options.extensions };
  if (workflowPath) {
    const document = loadWorkflowDocument(workflowFile(workspace, workflowPath), load);
    if (Object.keys(document.stages).length === 0) {
      throw new ConfigurationError(`${document.id}: declares no stages.`);
    }
    return document;
  }
  if (workflowId) return loadNamedWorkflow(workspace, workflowId, load);
  throw new ConfigurationError('Workflow not found.');
}
