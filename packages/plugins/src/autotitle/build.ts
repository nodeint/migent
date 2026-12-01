const MAX_TASK_CHARACTERS = 2000;

export interface TitlePromptInput {
  readonly task: string;
  readonly instructions?: string;
}

/** Pure: the fixed instruction, the optional `instructions`, then the task text cut to 2,000 characters. */
export function buildPrompt({ task, instructions }: TitlePromptInput): string {
  return [
    'You write a short title for a Migent session from its task text.',
    'Answer with the title only: one line of plain text, no quotes, at most 80 characters.',
    'Describe what distinguishes this task from others.',
    ...(instructions === undefined ? [] : [instructions]),
    '',
    'Task:',
    task.slice(0, MAX_TASK_CHARACTERS),
  ].join('\n');
}
