const MAX_TASK_CHARACTERS = 2000;

/** Pure: the fixed instruction followed by the task text cut to 2,000 characters. */
export function buildPrompt(task: string): string {
  return [
    'You write a short title for a Migent session from its task text.',
    'Answer with the title only: one line of plain text, no quotes, at most 80 characters.',
    'Describe what distinguishes this task from others.',
    '',
    'Task:',
    task.slice(0, MAX_TASK_CHARACTERS),
  ].join('\n');
}
