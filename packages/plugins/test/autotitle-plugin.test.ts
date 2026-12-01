import type { PluginCallContext, PluginHandler, PluginHookInput } from '@nodeint/migent-contracts';
import { expect, test } from 'vitest';

import { autotitlePlugin, buildTitlePrompt, cleanTitle } from '../src/index.ts';

test.each([
  ['trailing newline', 'Fix login\n', 'Fix login'],
  ['first non-blank line wins', '\n\nFix login\nbecause of x', 'Fix login'],
  ['Title prefix', 'title: Fix login', 'Fix login'],
  ['hash heading', '## Fix login', 'Fix login'],
  ['prefix then hash heading', 'Title: ## Fix login', 'Fix login'],
  ['prefix and markers only', 'Title: ##', ''],
  ['quotes', '"Fix login"', 'Fix login'],
  ['backticks', '`Fix login`', 'Fix login'],
  ['curly quotes', '\u201CFix login\u201D', 'Fix login'],
  ['whitespace collapse', 'Fix   the\t login', 'Fix the login'],
  ['blank output', '  \n ', ''],
])('cleanTitle: %s', (_name, output, expected) => {
  expect(cleanTitle(output)).toBe(expected);
});

test('cleanTitle cuts a long title at the last word boundary within 80 characters', () => {
  const words = Array.from({ length: 30 }, () => 'word').join(' ');
  const title = cleanTitle(words);
  expect(title).toBe(Array.from({ length: 16 }, () => 'word').join(' '));
  expect(title.length).toBeLessThanOrEqual(80);
});

test('cleanTitle cuts hard at 80 when there is no space', () => {
  expect(cleanTitle('x'.repeat(200))).toBe('x'.repeat(80));
});

test('buildPrompt cuts the task at 2,000 characters', () => {
  const prompt = buildTitlePrompt({ task: 'a'.repeat(3000) });
  expect(prompt.endsWith('a'.repeat(2000))).toBe(true);
  expect(prompt.endsWith('a'.repeat(2001))).toBe(false);
});

async function handlerOf(): Promise<PluginHandler> {
  const handlers = new Map<string, PluginHandler>();
  const migent = { events: { on: (kind: string, handler: PluginHandler) => handlers.set(kind, handler) } };
  await autotitlePlugin.activate({}, migent as never);
  return handlers.get('session.started')!;
}

const inputOf = (
  event: string,
  task: string,
  extra: Record<string, unknown> = {},
  status: Record<string, unknown> = {},
): PluginHookInput => ({
  hook: 'session.started',
  session: { id: 's', task_summary: null, status: { task, ...status }, trigger: { event }, ...extra },
}) as unknown as PluginHookInput;

function callOf(reply: { text: string | null; error: string | null }) {
  const prompts: string[] = [];
  const call = { agents: { invoke: async (prompt: string) => { prompts.push(prompt); return reply; } } };
  return { call: call as unknown as PluginCallContext, prompts };
}

test('a new session proposes the cleaned title from one agent call', async () => {
  const { call, prompts } = callOf({ text: 'Title: "Fix login"\n', error: null });
  expect(await (await handlerOf())(inputOf('session.created', 'fix the login bug'), call)).toEqual([{ kind: 'title', title: 'Fix login' }]);
  expect(prompts).toHaveLength(1);
});

test('an activated prepared session with a title makes no agent call', async () => {
  const { call, prompts } = callOf({ text: 'x', error: null });
  const input = inputOf('session.activated', '', { task: 'task body' }, { title: 'My title' });
  expect(await (await handlerOf())(input, call)).toEqual([{ kind: 'none' }]);
  expect(prompts).toHaveLength(0);
});

test('an activated untitled prepared session titles from the task.md text', async () => {
  const { call, prompts } = callOf({ text: 'Fix login', error: null });
  const input = inputOf('session.activated', '', { task: 'fix the login bug' });
  expect(await (await handlerOf())(input, call)).toEqual([{ kind: 'title', title: 'Fix login' }]);
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain('fix the login bug');
});

test('an activated untitled session with no task text fails', async () => {
  const { call, prompts } = callOf({ text: 'x', error: null });
  const input = inputOf('session.activated', '', { task: null });
  await expect((await handlerOf())(input, call)).rejects.toThrow('No task text to title.');
  expect(prompts).toHaveLength(0);
});

test('a blank task makes no agent call', async () => {
  const { call, prompts } = callOf({ text: 'x', error: null });
  expect(await (await handlerOf())(inputOf('session.created', '  '), call)).toEqual([{ kind: 'none' }]);
  expect(prompts).toHaveLength(0);
});

test('an agent error throws with the provider message', async () => {
  const handler = await handlerOf();
  await expect(handler(inputOf('session.created', 't'), callOf({ text: null, error: 'boom' }).call)).rejects.toThrow('boom');
});

test('output that cleans to nothing throws', async () => {
  const handler = await handlerOf();
  await expect(handler(inputOf('session.created', 't'), callOf({ text: 'Title: ##\n', error: null }).call)).rejects.toThrow(/no usable title/);
});

test('buildPrompt without instructions keeps the fixed text', () => {
  expect(buildTitlePrompt({ task: 'Fix login' })).toBe([
    'You write a short title for a Migent session from its task text.',
    'Answer with the title only: one line of plain text, no quotes, at most 80 characters.',
    'Describe what distinguishes this task from others.',
    '',
    'Task:',
    'Fix login',
  ].join('\n'));
});

test('buildPrompt places instructions between the fixed lines and the task', () => {
  expect(buildTitlePrompt({ task: 'Fix login', instructions: 'Write in French.' })).toBe([
    'You write a short title for a Migent session from its task text.',
    'Answer with the title only: one line of plain text, no quotes, at most 80 characters.',
    'Describe what distinguishes this task from others.',
    'Write in French.',
    '',
    'Task:',
    'Fix login',
  ].join('\n'));
});
