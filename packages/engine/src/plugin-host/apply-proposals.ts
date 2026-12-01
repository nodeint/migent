import path from 'node:path';

import type { PluginEventProposal } from '@nodeint/migent-contracts';
import { readParsedEvents, type SessionStore } from '@nodeint/migent-session';

import { writePluginArtifact } from './artifact-write.js';
import type { SelectedPlugin } from './selection.js';

type Result = Record<string, unknown>;
/** A failed apply. `onError: 'ignore'` marks a title write, which never holds or fails the run, whatever the policy. */
type Failed = { readonly kind: 'fail'; readonly reason: 'error'; readonly error: string; readonly onError?: 'ignore' };
type Applied = { readonly result: Result; readonly summary?: string };

/** What applying the validated proposals of one invocation produced. `summary` is set by an applied title. */
export interface AppliedProposals {
  readonly results: Result[];
  readonly summary: string | null;
}

/** The session the proposals are applied to. */
export interface ApplyTarget {
  readonly directory: string;
  readonly sessionId: string;
  readonly store: SessionStore;
  readonly invocationId: string;
}

const isFailed = (outcome: Applied | Failed): outcome is Failed => 'kind' in outcome;
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Writes a generated title unless the core owns it already. A prepared session the user titled has an explicit
 * title; an existing record is a user or earlier generated title. Any throw becomes an advisory failure.
 */
function applyTitle(plugin: SelectedPlugin, target: ApplyTarget, title: string): Applied | Failed {
  const rejected = (reason: string): Applied => ({ result: { kind: 'title', status: 'rejected', reason } });
  try {
    const created = readParsedEvents(path.join(target.directory, 'events.jsonl')).find((event) => event.event === 'session.created');
    if (created?.data.prepared === true && typeof created.data.title === 'string' && created.data.title !== '') return rejected('explicit_title');
    const origin = { plugin: plugin.id, invocationId: target.invocationId };
    const written = target.store.applyGeneratedTitle(target.sessionId, title, origin);
    if (!written.applied) return rejected(written.reason);
    return { result: { kind: 'title', status: 'applied' }, summary: `title: ${written.title}` };
  } catch (error) {
    return { kind: 'fail', reason: 'error', error: messageOf(error), onError: 'ignore' };
  }
}

function applyArtifact(
  plugin: SelectedPlugin,
  target: ApplyTarget,
  proposal: Extract<PluginEventProposal, { kind: 'artifact' }>,
): Applied | Failed {
  const claim = plugin.manifest.uses.artifacts.find((entry) => entry.name === proposal.name);
  const written = writePluginArtifact(target.directory, { pluginId: plugin.id, proposal, mode: claim?.mode ?? 'replace' });
  return 'error' in written ? { kind: 'fail', reason: 'error', error: written.error } : { result: written.result };
}

function applyOne(plugin: SelectedPlugin, target: ApplyTarget, item: PluginEventProposal): Applied | Failed {
  if (item.kind === 'title') return applyTitle(plugin, target, item.title);
  if (item.kind === 'artifact') return applyArtifact(plugin, target, item);
  return { result: { kind: item.kind, status: 'applied' } };
}

/** Applies validated proposals in order. The first failure stops the invocation and records no decision. */
export function applyProposals(
  plugin: SelectedPlugin,
  target: ApplyTarget,
  proposals: readonly PluginEventProposal[],
): AppliedProposals | Failed {
  const results: Result[] = [];
  let summary: string | null = null;
  for (const item of proposals) {
    const applied = applyOne(plugin, target, item);
    if (isFailed(applied)) return applied;
    results.push(applied.result);
    summary = applied.summary ?? summary;
  }
  return { results, summary };
}
