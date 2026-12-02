import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { ExtensionCatalog } from '@nodeint/migent-contracts';
import { parseWorkflowMapping } from '@nodeint/migent-workflow';
import { afterEach, describe, expect, test } from 'vitest';
import { parse, stringify } from 'yaml';

import type { FrozenStagePrompts } from '../src/freeze-stage-prompts.ts';
import { readWorkflowFreeze, WORKFLOW_FREEZE_FILE, writeWorkflowFreeze } from '../src/session-freeze.ts';

const sweepStage = { type: 'object', properties: { sweep: { type: 'string' } }, required: [] } as unknown as
  NonNullable<ExtensionCatalog[number]['fields']['stage']>;

const catalog: ExtensionCatalog = [{
  plugin: 'sweeper',
  version: 1,
  fields: { stage: sweepStage },
  unattended: { trigger: 'sweep', execution_kind: 'sweep_run' },
}];

describe('freeze of an unattended stage', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function freeze(stagePrompts?: unknown): { workspace: string; file: string } {
    const workspace = mkdtempSync(path.join(tmpdir(), 'migent-freeze-unattended-'));
    dirs.push(workspace);
    mkdirSync(path.join(workspace, '.migent'));
    writeFileSync(path.join(workspace, '.migent/config.yaml'), 'roles:\n  developer:\n    agent: a\nagents:\n  a:\n    client: { type: fake }\n    model: m\n');
    const workflow = parseWorkflowMapping(
      { schema_version: 8, id: 'flow', stages: [{ id: 'a', depends_on: [], sweep: 'go' }, { id: 'b', role: 'developer', depends_on: ['a'] }] },
      'flow.yaml',
      { extensions: catalog },
    );
    writeWorkflowFreeze(workspace, {
      workspace, workflow, extensions: catalog,
      ...(stagePrompts === undefined ? {} : {
        plugins: {
          classify: () => null, snapshot: () => [], stagePrompts: () => stagePrompts as FrozenStagePrompts,
        },
      }),
    });
    return { workspace, file: path.join(workspace, WORKFLOW_FREEZE_FILE) };
  }

  const rewrite = (file: string, change: (body: Record<string, any>) => void): void => {
    const body = parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    change(body);
    writeFileSync(file, stringify(body));
  };

  test('the freeze records the unattended declaration, and a read without the catalog parses the stage from it', () => {
    const { workspace, file } = freeze();
    const written = parse(readFileSync(file, 'utf8')) as Record<string, any>;
    expect(written.extensions.sweeper.unattended).toEqual({ trigger: 'sweep', execution_kind: 'sweep_run' });
    const read = readWorkflowFreeze(workspace, { extensions: [] });
    expect(read?.workflow.stages.a).toMatchObject({ role: null });
    expect(read?.extensions.records.sweeper?.unattended).toEqual({ trigger: 'sweep', execution_kind: 'sweep_run' });
  });

  test.each([
    ['a non-mapping value', 'oops'],
    ['a missing execution kind', { trigger: 'sweep' }],
    ['a blank trigger', { trigger: '', execution_kind: 'sweep_run' }],
  ])('%s makes the freeze corrupt', (_name, value) => {
    const { workspace, file } = freeze();
    rewrite(file, (body) => {
      body.extensions.sweeper.unattended = value;
    });
    expect(() => readWorkflowFreeze(workspace)).toThrow(/corrupt/);
  });

  test('frozen stage prompts round trip, and a malformed one is corrupt', () => {
    const { workspace, file } = freeze({ b: { sweeper: { title: 'Sweep', body: 'Run the sweep.' } } });
    const read = readWorkflowFreeze(workspace);
    expect(read?.stagePrompts).toEqual({ b: { sweeper: { title: 'Sweep', body: 'Run the sweep.' } } });
    expect(read?.extensions.targets.b ?? {}).toEqual({});
    expect(parse(readFileSync(file, 'utf8')).stage_prompts).toBeUndefined();
    rewrite(file, (body) => {
      body.targets.b.extensions.$stage_prompts.sweeper.body = '  ';
    });
    expect(() => readWorkflowFreeze(workspace)).toThrow(/corrupt/);
  });

  test('an agent key named stage_prompt coexists with a contributed prompt and reads back unchanged', () => {
    const { workspace, file } = freeze({ b: { sweeper: { title: 'Sweep', body: 'Run the sweep.' } } });
    rewrite(file, (body) => {
      body.targets.b.extensions.sweeper = { stage_prompt: 'agent value' };
    });
    const read = readWorkflowFreeze(workspace);
    expect(read?.extensions.targets.b).toEqual({ sweeper: { stage_prompt: 'agent value' } });
    expect(read?.stagePrompts.b?.sweeper).toEqual({ title: 'Sweep', body: 'Run the sweep.' });
    rewrite(file, (body) => {
      delete body.targets.b.extensions.$stage_prompts;
    });
    const without = readWorkflowFreeze(workspace);
    expect(without?.extensions.targets.b).toEqual({ sweeper: { stage_prompt: 'agent value' } });
    expect(without?.stagePrompts).toEqual({});
  });
});
