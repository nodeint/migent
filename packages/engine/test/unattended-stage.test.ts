import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import type {
  ExtensionCatalog, LifecycleHandler, LifecyclePoint, Plugin, PluginRegistry, TSchema,
} from '@nodeint/migent-contracts';
import { readWorkflowFreeze } from '@nodeint/migent-session';
import { describe, expect, test } from 'vitest';

import { AgentToolRunner, executeNamedWorkflow } from '../src/index.ts';
import { registryOf, ScriptedClient, tempDir } from './support.ts';

const open = { type: 'object' } as unknown as TSchema;
const stageSchema = {
  type: 'object', properties: { sweep: { type: ['string', 'null'] } },
} as unknown as Extract<ExtensionCatalog[number]['fields']['stage'], object>;

const catalog: ExtensionCatalog = [{
  plugin: 'sweeper',
  version: 1,
  fields: { stage: stageSchema },
  unattended: { trigger: 'sweep', execution_kind: 'sweep_run' },
  reasons: { sweep_stuck: 'held_rerun', sweep_asked: 'held_conversation' },
  files: { names: ['sweep.md'], report: { file: 'sweep.md', pointer: 'sweep.last_report' }, cli_label: 'sweep' },
  progress_field: 'sweep',
}];

const CONFIG = 'agents:\n  fake:\n    client: { type: fake }\n    model: m1\nroles:\n  developer:\n    agent: fake\n'
  + 'plugins:\n  sweeper:\n    enabled: true\n';
const workflow = 'schema_version: 8\nid: wf\nstages:\n  - id: sweep\n    sweep: go\n';

const sweeper = (handler: LifecycleHandler | null): Plugin => ({
  manifest: {
    id: 'sweeper', version: '1.0.0', apiVersion: { major: 1, minor: 5 }, advisory: false, configSchema: open,
    uses: {
      operations: [], events: [], session: [], artifacts: [], agents: false, config: [],
      lifecycle: ['stage.unattended'], commands: true,
    },
    extensions: catalog[0],
  },
  activate: (_options, migent) => {
    if (handler !== null) migent.lifecycle.on('stage.unattended' as LifecyclePoint, handler);
  },
});

function setup(plugin: Plugin, config = CONFIG, flow = workflow) {
  const workspace = tempDir('migent-unattended-');
  mkdirSync(path.join(workspace, '.migent', 'workflows'), { recursive: true });
  writeFileSync(path.join(workspace, '.migent', 'config.yaml'), config, 'utf8');
  writeFileSync(path.join(workspace, '.migent', 'workflows', 'wf.yaml'), flow, 'utf8');
  const client = new ScriptedClient([]);
  const runner = new AgentToolRunner(registryOf({ fake: client }), 10);
  runner.pluginRegistry = {
    ids: () => [plugin.manifest.id], get: (id) => (id === plugin.manifest.id ? plugin : undefined),
  } satisfies PluginRegistry;
  return { workspace, runner, client };
}

const executionOf = (workspace: string, sessionId: string, name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(
    path.join(workspace, '.migent', 'sessions', sessionId, 'executions', name, 'execution.json'), 'utf8',
  )) as Record<string, unknown>;

describe('unattended stage', () => {
  test('runs on stage.unattended with no client, records its declared kind, and completes', async () => {
    const seen: string[] = [];
    const { workspace, runner, client } = setup(sweeper(async (input) => {
      seen.push(`${input.stage}:${input.form}`);
      return { directive: 'proceed', progress: { last_report: 'x' } };
    }));
    const result = await executeNamedWorkflow(workspace, { workflowId: 'wf', task: 'go', extensions: catalog }, runner);
    expect(result).toMatchObject({ code: 0, stopReason: 'completed' });
    expect(seen).toEqual(['sweep:unattended']);
    expect(client.calls).toHaveLength(0);
    const execution = executionOf(workspace, result.sessionId, '0001-sweep--attempt-01');
    expect(execution).toMatchObject({ kind: 'sweep_run', status: 'completed', sweep: { last_report: 'x' } });
    const freeze = readWorkflowFreeze(path.join(workspace, '.migent', 'sessions', result.sessionId));
    expect(freeze?.extensions.records.sweeper?.unattended).toEqual({ trigger: 'sweep', execution_kind: 'sweep_run' });
  });

  test('a declared held_rerun reason exits 7, and session continue reruns it with no client', async () => {
    let calls = 0;
    const { workspace, runner, client } = setup(sweeper(async () => {
      calls += 1;
      return calls === 1
        ? { directive: 'fail', reason: 'sweep_stuck', message: 'stuck' }
        : { directive: 'proceed' };
    }));
    const first = await executeNamedWorkflow(workspace, { workflowId: 'wf', task: 'go', extensions: catalog }, runner);
    expect(first.code).toBe(7);
    expect(first.stopExecutionId).toBe('0001-sweep--attempt-01');
    expect(executionOf(workspace, first.sessionId, '0001-sweep--attempt-01')).toMatchObject({
      status: 'failed', failure_reason: 'sweep_stuck', kind: 'sweep_run',
    });
    const second = await executeNamedWorkflow(
      workspace, { workflowId: 'wf', sessionId: first.sessionId, continueFailed: true, extensions: catalog }, runner,
    );
    expect(second).toMatchObject({ code: 0, stopReason: 'completed' });
    expect(executionOf(workspace, first.sessionId, '0002-sweep--attempt-02')).toMatchObject({ kind: 'sweep_run' });
    expect(client.calls).toHaveLength(0);
  });

  test('a throwing handler fails closed with no held reason, and a missing handler records no plugin.failed', async () => {
    const thrown = setup(sweeper(async () => { throw new Error('boom'); }));
    const first = await executeNamedWorkflow(
      thrown.workspace, { workflowId: 'wf', task: 'go', extensions: catalog }, thrown.runner,
    );
    expect(first.code).toBe(3);
    const execution = executionOf(thrown.workspace, first.sessionId, '0001-sweep--attempt-01');
    expect(execution.status).toBe('failed');
    expect(execution.failure_reason ?? null).toBeNull();
    const missing = setup(sweeper(null));
    const second = await executeNamedWorkflow(
      missing.workspace, { workflowId: 'wf', task: 'go', extensions: catalog }, missing.runner,
    );
    expect(second.code).toBe(3);
    const events = readFileSync(
      path.join(missing.workspace, '.migent', 'sessions', second.sessionId, 'events.jsonl'), 'utf8',
    );
    expect(events).not.toContain('plugin.failed');
  });

  test('a declared held_conversation reason exits 6', async () => {
    const { workspace, runner } = setup(sweeper(async () => (
      { directive: 'fail', reason: 'sweep_asked', message: 'need input', resume_prompt: 'Answer the question.' }
    )));
    const result = await executeNamedWorkflow(workspace, { workflowId: 'wf', task: 'go', extensions: catalog }, runner);
    expect(result.code).toBe(6);
    expect(executionOf(workspace, result.sessionId, '0001-sweep--attempt-01')).toMatchObject({
      status: 'failed', failure_reason: 'sweep_asked',
    });
  });

  test.each([
    ['an invalid directive', { directive: 'bogus' }],
    ['an undeclared reason', { directive: 'fail', reason: 'not_declared', message: 'x' }],
  ])('%s fails closed with no held reason', async (_name, directive) => {
    const { workspace, runner, client } = setup(sweeper(async () => directive as never));
    const result = await executeNamedWorkflow(workspace, { workflowId: 'wf', task: 'go', extensions: catalog }, runner);
    expect(result.code).toBe(3);
    const execution = executionOf(workspace, result.sessionId, '0001-sweep--attempt-01');
    expect(execution.status).toBe('failed');
    expect(execution.failure_reason ?? null).toBeNull();
    expect(client.calls).toHaveLength(0);
  });

  test('a throw records one plugin.failed', async () => {
    const { workspace, runner } = setup(sweeper(async () => { throw new Error('boom'); }));
    const result = await executeNamedWorkflow(workspace, { workflowId: 'wf', task: 'go', extensions: catalog }, runner);
    const events = readFileSync(
      path.join(workspace, '.migent', 'sessions', result.sessionId, 'events.jsonl'), 'utf8',
    );
    expect(events.split('plugin.failed').length - 1).toBe(1);
  });
});

describe('unattended fail-closed matrix', () => {
  const returns = (value: unknown): LifecycleHandler => async () => value as never;
  const slow: LifecycleHandler = async () => {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    return { directive: 'proceed' };
  };
  const fast = `${CONFIG}    timeout_sec: 0.05
`;
  const cases: [string, LifecycleHandler | null, number, string | undefined][] = [
    ['a missing registration', null, 0, undefined],
    ['a throw', async () => { throw new Error('boom'); }, 1, undefined],
    ['an invalid directive field', returns({ directive: 'bogus' }), 1, undefined],
    ['an undeclared reason', returns({ directive: 'fail', reason: 'nope', message: 'x' }), 1, undefined],
    ['a deadline', slow, 1, fast],
  ];

  test.each(cases)('%s: fails closed, is not held, and continue reruns the declared kind', async (
    _name, handler, failed, config,
  ) => {
    const { workspace, runner, client } = setup(sweeper(handler), config);
    const first = await executeNamedWorkflow(workspace, { workflowId: 'wf', task: 'go', extensions: catalog }, runner);
    expect(first.code).toBe(3);
    const execution = executionOf(workspace, first.sessionId, '0001-sweep--attempt-01');
    expect(execution.status).toBe('failed');
    expect(execution.failure_reason ?? null).toBeNull();
    const events = readFileSync(
      path.join(workspace, '.migent', 'sessions', first.sessionId, 'events.jsonl'), 'utf8',
    );
    expect(events.split('plugin.failed').length - 1).toBe(failed);
    if (failed === 1) expect(events).toContain('"on_error":"ignore"');
    if (config !== undefined) expect(events).toContain('timeout');
    expect(client.calls).toHaveLength(0);
    const second = await executeNamedWorkflow(
      workspace, { workflowId: 'wf', sessionId: first.sessionId, continueFailed: true, extensions: catalog }, runner,
    );
    expect(second.code).toBe(3);
    expect(executionOf(workspace, first.sessionId, '0002-sweep--attempt-02')).toMatchObject({ kind: 'sweep_run' });
    expect(client.calls).toHaveLength(0);
  });
});

describe('the stop execution of a scoped held stop', () => {
  const twoStages = ['schema_version: 8', 'id: wf', 'stages:', '  - id: a', '    sweep: go', '  - id: b', '    sweep: go', ''].join('\n');

  test('each explicit dispatch names its own execution, though both stages hold with the same reason', async () => {
    const { workspace, runner } = setup(
      sweeper(async () => ({ directive: 'fail', reason: 'sweep_stuck', message: 'stuck' })), CONFIG, twoStages,
    );
    const first = await executeNamedWorkflow(
      workspace, { workflowId: 'wf', task: 'go', stageId: 'a', extensions: catalog }, runner,
    );
    expect(first).toMatchObject({ code: 7, stopReason: 'sweep_stuck', stopExecutionId: '0001-a--attempt-01' });
    const second = await executeNamedWorkflow(
      workspace, { workflowId: 'wf', sessionId: first.sessionId, stageId: 'b', extensions: catalog }, runner,
    );
    expect(second).toMatchObject({ code: 7, stopReason: 'sweep_stuck', stopExecutionId: '0002-b--attempt-01' });
    expect(second.stages.map((stage) => stage.execution_id)).toEqual(['0002-b--attempt-01']);
  });

  test('an idle stop names the scheduler-selected failure', async () => {
    const { workspace, runner } = setup(
      sweeper(async () => ({ directive: 'fail', reason: 'sweep_stuck', message: 'stuck' })), CONFIG, twoStages,
    );
    const result = await executeNamedWorkflow(workspace, { workflowId: 'wf', task: 'go', extensions: catalog }, runner);
    expect(result).toMatchObject({ code: 7, stopReason: 'sweep_stuck' });
    expect(result.stopExecutionId).toBe(result.stages.find((stage) => stage.failure_reason === 'sweep_stuck')?.execution_id);
  });
});
