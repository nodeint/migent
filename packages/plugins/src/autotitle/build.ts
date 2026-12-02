import type { PluginPriorArtifact } from '@nodeint/migent-contracts';

const MAX_TASK_CHARACTERS = 2000;

export interface TitlePromptInput {
  readonly task: string;
  readonly instructions?: string;
  readonly priorArtifacts?: readonly PluginPriorArtifact[];
}

function artifactBlock(entry: PluginPriorArtifact): string {
  const note = entry.truncated ? ' (shortened: the file is longer than shown)' : '';
  return `### ${entry.name} (${entry.path})${note}\n${entry.content ?? ''}`;
}

/**
 * Pure: the fixed instruction, the optional `instructions`, the task text cut to 2,000 characters, then one block per
 * prior artifact with content. Skipped entries are left out.
 */
export function buildPrompt({ task, instructions, priorArtifacts = [] }: TitlePromptInput): string {
  const blocks = priorArtifacts.filter((entry) => entry.skipped === null && entry.content !== null).map(artifactBlock);
  return [
    'You write a short title for a Migent session from its task text.',
    'Answer with the title only: one line of plain text, no quotes, at most 80 characters.',
    'Describe what distinguishes this task from others.',
    ...(instructions === undefined ? [] : [instructions]),
    '',
    'Task:',
    task.slice(0, MAX_TASK_CHARACTERS),
    ...(blocks.length === 0 ? [] : ['', 'Prior session artifacts:', ...blocks]),
  ].join('\n');
}
