import { isValid, PluginEventProposal,type PluginHook } from '@nodeint/migent-contracts';

import type { PluginFailure } from './holds.js';
import type { SelectedPlugin } from './selection.js';

/** A safe output file name: one path segment, no separators, no leading dot, no `..`. */
const SAFE_OUTPUT_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

export function isSafeOutputName(name: string): boolean {
  return SAFE_OUTPUT_NAME.test(name) && !name.includes('..');
}

export type ProposalFailure = { readonly kind: 'fail'; readonly reason: PluginFailure['reason']; readonly error: string };

type Earlier = readonly PluginEventProposal[];

/** The reason an artifact proposal is invalid, or null. At most one per invocation, and it must match a claim. */
function artifactProblem(
  plugin: SelectedPlugin,
  item: Extract<PluginEventProposal, { kind: 'artifact' }>,
  context: { index: number; earlier: Earlier },
): string | null {
  const { index, earlier } = context;
  if (earlier.some((entry) => entry.kind === 'artifact')) return 'An invocation may propose at most one artifact.';
  if (!isSafeOutputName(item.name)) return `Proposal ${index} has an unsafe artifact name: ${JSON.stringify(item.name)}.`;
  if (!plugin.manifest.uses.artifacts.some((claim) => claim.name === item.name)) {
    return `Proposal ${index} names artifact "${item.name}", which uses.artifacts does not declare.`;
  }
  return null;
}

/** The reason a title proposal is invalid, or null. It follows the rename rules on the raw value. */
function titleProblem(
  plugin: SelectedPlugin,
  item: Extract<PluginEventProposal, { kind: 'title' }>,
  context: { index: number; earlier: Earlier; hook: PluginHook },
): string | null {
  const { index, earlier, hook } = context;
  if (plugin.manifest.uses.title !== true) return `Proposal ${index} is a title, which uses.title does not declare.`;
  if (hook !== 'session.started') return `Proposal ${index} is a title from ${hook}; only session.started may propose one.`;
  if (earlier.some((entry) => entry.kind === 'title')) return 'An invocation may propose at most one title.';
  if (/[\r\n]/.test(item.title) || item.title.trim() === '') {
    return `Proposal ${index} has a title that is blank or has a line break.`;
  }
  return null;
}

function proposalProblem(
  plugin: SelectedPlugin,
  item: PluginEventProposal,
  context: { index: number; earlier: Earlier; hook: PluginHook },
): string | null {
  if (item.kind === 'artifact') return artifactProblem(plugin, item, context);
  if (item.kind === 'title') return titleProblem(plugin, item, context);
  return null;
}

/**
 * Validates every proposal of one invocation. Any invalid entry rejects the whole invocation. At most one
 * artifact and at most one title are allowed. An artifact must match a `uses.artifacts` claim, and a title needs
 * `uses.title` and the `session.started` hook.
 */
export function validateProposals(
  plugin: SelectedPlugin,
  raw: unknown,
  hook: PluginHook,
): { readonly proposals: readonly PluginEventProposal[] } | ProposalFailure {
  const invalid = (error: string): ProposalFailure => ({ kind: 'fail', reason: 'invalid_intent', error });
  if (!Array.isArray(raw)) return invalid('The hook must return an array of proposals.');
  const proposals: PluginEventProposal[] = [];
  for (const [index, item] of raw.entries()) {
    if (!isValid(PluginEventProposal, item)) return invalid(`Proposal ${index} is not a valid plugin proposal.`);
    const problem = proposalProblem(plugin, item, { index, earlier: proposals, hook });
    if (problem !== null) return invalid(problem);
    proposals.push(item);
  }
  return { proposals };
}
