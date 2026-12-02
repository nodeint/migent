import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import type {
  ExtensionCatalog, LifecycleHandler, LifecyclePoint, Plugin, PluginRegistry, TSchema,
} from '@nodeint/migent-contracts';
import { createPluginRegistry } from '@nodeint/migent-plugins';
import { readWorkflowFreeze, SessionStore } from '@nodeint/migent-session';
import { describe, expect, test } from 'vitest';

import { AgentToolRunner, executeNamedWorkflow } from '../src/index.ts';
import { ageProviderEvents, registryOf, ScriptedClient, tempDir } from './support.ts';

const open = { type: 'object' } as unknown as TSchema;
const stageSchema = { type: 'object', properties: { probe: { type: ['string', 'null'] } } } as unknown as
  Extract<ExtensionCatalog[number]['fields']['stage'], object>;
const catalog: ExtensionCatalog = [{
  plugin: 'asker',
  version: 1,
  fields: { stage: stageSchema },
  triggers: { 'outcome.proposed': 'probe' },
  reasons: { asker_held: 'held_conversation' },
}];
const COMPLETE = 'status: complete\n\ndone';
const POLICY = '  prompt_cache_ttl:\n    policies:\n      fake:\n        match: { client: fake }\n'
  + '        cache_ttl: 1s\n        on_expired: fresh\n';
const configOf = (model: string, ttl: boolean): string =>
  `agents:\n  fake:\n    client: { type: fake }\n    model: ${model}\nroles:\n  developer:\n    agent: fake\n`
  + `plugins:\n  asker:\n    enabled: true\n${ttl ? POLICY : ''}`;
const workflow = 'schema_version: 8\nid: wf\nstages:\n  - id: one\n    role: developer\n    probe: go\n';

function asker(handler: LifecycleHandler): Plugin {
  return {
    manifest: {
      id: 'asker', version: '1.0.0', apiVersion: { major: 1, minor: 5 }, advisory: false, configSchema: open,
      uses: {
        operations: [], events: [], session: [], artifacts: [], agents: false, config: [],
        lifecycle: ['outcome.proposed'], commands: true,
      },
      extensions: catalog[0],
    },
    activate: (_options, migent) => { migent.lifecycle.on('outcome.proposed' as LifecyclePoint, handler); },
  };
}

function setup(plugin: Plugin, replies: string[], config = configOf('m1', false)) {
  const workspace = tempDir('migent-held-resume-');
  mkdirSync(path.join(workspace, '.migent', 'workflows'), { recursive: true });
  writeFileSync(path.join(workspace, '.migent', 'config.yaml'), config, 'utf8');
  writeFileSync(path.join(workspace, '.migent', 'workflows', 'wf.yaml'), workflow, 'utf8');
  const client = new ScriptedClient(replies);
  const runner = new AgentToolRunner(registryOf({ fake: client }), 10);
  const base = createPluginRegistry();
  runner.pluginRegistry = {
    ids: () => [...base.ids(), plugin.manifest.id],
    get: (id) => (id === plugin.manifest.id ? plugin : base.get(id)),
  } satisfies PluginRegistry;
  return { workspace, client, runner };
}

const holdOnce = (resumePrompt: string): LifecycleHandler => {
  let calls = 0;
  return async () => {
    calls += 1;
    return calls === 1
      ? { directive: 'fail', reason: 'asker_held', message: 'held', resume_prompt: resumePrompt }
      : { directive: 'proceed' };
  };
};

const request = (sessionId: string) => ({ workflowId: 'wf', sessionId, continueFailed: true, extensions: catalog });

function ageAll(workspace: string, sessionId: string): void {
  for (const row of new SessionStore(workspace).executionSnapshots(sessionId)) {
    const file = path.join(workspace, '.migent', 'sessions', sessionId, 'executions', row.executionId, 'execution.json');
    const metadata = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    writeFileSync(file, JSON.stringify({ ...metadata, completed_at: '2026-01-01T00:00:00.000+00:00' }));
    ageProviderEvents(file);
  }
}

describe('a held conversation of a non-verify plugin', () => {
  test('exit 6, and a resume in the same conversation sends the stored resume prompt alone', async () => {
    const { workspace, client, runner } = setup(asker(holdOnce('Answer the held question.')), [COMPLETE, COMPLETE]);
    const first = await executeNamedWorkflow(workspace, { workflowId: 'wf', task: 'go', extensions: catalog }, runner);
    expect(first.code).toBe(6);
    const second = await executeNamedWorkflow(workspace, request(first.sessionId), runner);
    expect(second).toMatchObject({ code: 0, stopReason: 'completed' });
    expect(client.calls).toHaveLength(2);
    const prompt = client.calls[1]?.prompt ?? '';
    expect(prompt).toContain('Answer the held question.');
    expect(prompt).not.toContain('## Stage: one');
    expect(client.calls[1]?.agentId).not.toBeNull();
  });

  test('a resume after the cache expired starts fresh: the full stage prompt, then the resume prompt', async () => {
    const { workspace, client, runner } = setup(
      asker(holdOnce('Answer the held question.')), [COMPLETE, COMPLETE], configOf('m1', true),
    );
    const first = await executeNamedWorkflow(workspace, { workflowId: 'wf', task: 'go', extensions: catalog }, runner);
    expect(first.code).toBe(6);
    ageAll(workspace, first.sessionId);
    const second = await executeNamedWorkflow(workspace, request(first.sessionId), runner);
    expect(second).toMatchObject({ code: 0, stopReason: 'completed' });
    const prompt = client.calls[1]?.prompt ?? '';
    expect(client.calls[1]?.agentId).toBeNull();
    expect(prompt).toContain('## Stage: one (role: developer)');
    expect(prompt.indexOf('## Stage: one')).toBeLessThan(prompt.indexOf('Answer the held question.'));
  });

  test('a changed live model does not change the frozen target the held conversation resumes on', async () => {
    const { workspace, client, runner } = setup(asker(holdOnce('Answer the held question.')), [COMPLETE, COMPLETE]);
    const first = await executeNamedWorkflow(workspace, { workflowId: 'wf', task: 'go', extensions: catalog }, runner);
    expect(first.code).toBe(6);
    writeFileSync(path.join(workspace, '.migent', 'config.yaml'), configOf('m2', false), 'utf8');
    const second = await executeNamedWorkflow(workspace, request(first.sessionId), runner);
    expect(second.code).toBe(0);
    expect(client.calls.map((call) => call.model)).toEqual(['m1', 'm1']);
  });

  test.each([
    ['model', 'conversation.json', { model: 'other-model' }, /different client, model, or options/],
    ['client', 'execution.json', { client: 'claude-code' }, /the frozen target names fake, but the execution ran claude-code/],
  ])('a recorded %s that differs from the resume target is refused, and no provider turn runs', async (
    _name, recordFile, change, refusal,
  ) => {
    const { workspace, client, runner } = setup(asker(holdOnce('Answer the held question.')), [COMPLETE, COMPLETE]);
    const first = await executeNamedWorkflow(workspace, { workflowId: 'wf', task: 'go', extensions: catalog }, runner);
    expect(first.code).toBe(6);
    const file = path.join(
      workspace, '.migent', 'sessions', first.sessionId, 'executions', '0001-one--attempt-01', recordFile,
    );
    const record = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    writeFileSync(file, JSON.stringify({ ...record, ...change }));
    const outcome = await executeNamedWorkflow(workspace, request(first.sessionId), runner).then(
      (result) => ({ result, error: null }),
      (error: unknown) => ({ result: null, error: String(error) }),
    );
    const message = outcome.error ?? JSON.stringify(outcome.result);
    expect(message).toMatch(refusal);
    expect(client.calls).toHaveLength(1);
  });

  test('a frozen contribution is not evaluated again on resume', async () => {
    let evaluations = 0;
    const plugin = asker(holdOnce('Answer the held question.'));
    plugin.stagePrompt = () => {
      evaluations += 1;
      return { title: 'Held rules', body: `Rule set ${evaluations}.` };
    };
    const { workspace, client, runner } = setup(plugin, [COMPLETE, COMPLETE], configOf('m1', true));
    const first = await executeNamedWorkflow(workspace, { workflowId: 'wf', task: 'go', extensions: catalog }, runner);
    expect(first.code).toBe(6);
    expect(client.calls[0]?.prompt).toContain('### Held rules\n\nRule set 1.');
    const freeze = readWorkflowFreeze(path.join(workspace, '.migent', 'sessions', first.sessionId));
    expect(freeze?.stagePrompts.one?.asker).toEqual({ title: 'Held rules', body: 'Rule set 1.' });
    const frozenCount = evaluations;
    ageAll(workspace, first.sessionId);
    await executeNamedWorkflow(workspace, request(first.sessionId), runner);
    expect(evaluations).toBe(frozenCount);
    expect(client.calls[1]?.prompt).toContain('### Held rules\n\nRule set 1.');
  });
});
