import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { ExtensionCatalog, TObject } from '@nodeint/migent-contracts';
import { parseWorkflowMapping } from '@nodeint/migent-workflow';
import { afterEach, expect, test } from 'vitest';
import { parse, stringify } from 'yaml';

import { readWorkflowFreeze, WORKFLOW_FREEZE_FILE, writeWorkflowFreeze } from '../src/session-freeze.ts';

const gateStage = {
  type: 'object',
  properties: { gate: { type: 'string' }, gate_note: { type: 'string' } },
} as unknown as TObject;

/** `gate_note` needs `gate`. The test entry stands in for a plugin whose rules a freeze was validated with. */
const catalogAt = (version: number): ExtensionCatalog => [{
  plugin: 'gate',
  version,
  fields: { stage: gateStage },
  rules: (view) => view.stages.flatMap((stage) => {
    if (stage.keys.gate?.state === 'invalid') {
      return [{ message: `stages.${stage.id}.gate must be text.`, path: ['stages', stage.index, 'gate'] }];
    }
    if (stage.keys.gate_note?.state === 'valid' && stage.keys.gate?.state !== 'valid') {
      return [{ message: `stages.${stage.id}.gate_note requires gate.`, path: ['stages', stage.index, 'gate_note'] }];
    }
    return [];
  }),
}];

const CONFIG = `agents:
  grok:
    client:
      type: grok
    model: grok-4
roles:
  developer:
    agent: grok
`;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function freeze(): { workspace: string; file: string } {
  const workspace = mkdtempSync(path.join(tmpdir(), 'migent-freeze-rules-'));
  dirs.push(workspace);
  mkdirSync(path.join(workspace, '.migent'));
  writeFileSync(path.join(workspace, '.migent/config.yaml'), CONFIG);
  const catalog = catalogAt(1);
  const workflow = parseWorkflowMapping(
    { schema_version: 8, id: 'flow', stages: [{ id: 'a', role: 'developer', depends_on: [], gate: 'x', gate_note: 'x' }] },
    'flow.yaml',
    { extensions: catalog },
  );
  writeWorkflowFreeze(workspace, { workspace, workflow, extensions: catalog });
  return { workspace, file: path.join(workspace, WORKFLOW_FREEZE_FILE) };
}

/** Breaks the rule inside the frozen body: both keys were recorded, then the stage loses `gate`. */
function breakRule(file: string): void {
  const body = parse(readFileSync(file, 'utf8')) as { workflow: { stages: Record<string, unknown>[] } };
  const [first] = body.workflow.stages;
  if (first === undefined) throw new Error('the freeze has no stage');
  delete first.gate;
  writeFileSync(file, stringify(body));
}

test('a freeze whose recorded version matches the current catalog is corrupt when a rule is broken', () => {
  const { workspace, file } = freeze();
  breakRule(file);
  const read = (): unknown => readWorkflowFreeze(workspace, { extensions: catalogAt(1) });
  expect(read).toThrow(/corrupt.*stages\.a\.gate_note requires gate/s);
});

test('a freeze whose recorded version differs from the current catalog still reads', () => {
  const { workspace, file } = freeze();
  breakRule(file);
  const read = readWorkflowFreeze(workspace, { extensions: catalogAt(2) });
  expect(read?.workflow.stages.a?.extensions).toEqual({ gate: { gate_note: 'x' } });
});

test('a freeze of a plugin the current catalog no longer has still reads', () => {
  const { workspace, file } = freeze();
  breakRule(file);
  expect(readWorkflowFreeze(workspace, { extensions: [] })?.workflow.stages.a).toBeDefined();
});

/** Replaces the recorded string with a number: the value the owner's field schema rejects. */
function malformValue(file: string): void {
  const body = parse(readFileSync(file, 'utf8')) as { workflow: { stages: Record<string, unknown>[] } };
  const [first] = body.workflow.stages;
  if (first === undefined) throw new Error('the freeze has no stage');
  first.gate = 5;
  writeFileSync(file, stringify(body));
}

test('a malformed recorded value reaches the rules as invalid at the matching version, so the freeze is corrupt', () => {
  const { workspace, file } = freeze();
  malformValue(file);
  const read = (): unknown => readWorkflowFreeze(workspace, { extensions: catalogAt(1) });
  expect(read).toThrow(/corrupt.*Missing or invalid stages\.a\.gate\./s);
});

test('a malformed recorded value still reads at a mismatched version, as accept-any', () => {
  const { workspace, file } = freeze();
  malformValue(file);
  const read = readWorkflowFreeze(workspace, { extensions: catalogAt(2) });
  expect(read?.workflow.stages.a?.extensions).toEqual({ gate: { gate: 5, gate_note: 'x' } });
});

test('an unbroken freeze reads at the matching version', () => {
  const { workspace } = freeze();
  const read = readWorkflowFreeze(workspace, { extensions: catalogAt(1) });
  expect(read?.workflow.stages.a?.extensions).toEqual({ gate: { gate: 'x', gate_note: 'x' } });
});

function writeWorkspace(): string {
  const workspace = mkdtempSync(path.join(tmpdir(), 'migent-freeze-enforce-'));
  dirs.push(workspace);
  mkdirSync(path.join(workspace, '.migent'));
  writeFileSync(path.join(workspace, '.migent/config.yaml'), CONFIG);
  return workspace;
}

const gatedWorkflow = (catalog: ExtensionCatalog) => parseWorkflowMapping(
  { schema_version: 8, id: 'flow', stages: [{ id: 'a', role: 'developer', depends_on: [], gate: 'x' }] },
  'flow.yaml',
  { extensions: catalog },
);

test('a freeze write hands the catalog and the workflow body to the enforce hook, with no plugins section', () => {
  const workspace = writeWorkspace();
  const catalog = catalogAt(1);
  const seen: { catalog: ExtensionCatalog; stageKeys: string[] }[] = [];
  const plugins = {
    classify: () => 'frozen' as const,
    snapshot: () => [],
    enforce: (_config: Record<string, unknown>, body: Record<string, unknown>, used: ExtensionCatalog) => {
      const stages = body.stages as Record<string, unknown>[];
      seen.push({ catalog: used, stageKeys: Object.keys(stages[0] ?? {}) });
    },
  };
  writeWorkflowFreeze(workspace, { workspace, workflow: gatedWorkflow(catalog), extensions: catalog, plugins });
  expect(seen).toHaveLength(1);
  expect(seen[0]?.catalog).toBe(catalog);
  expect(seen[0]?.stageKeys).toContain('gate');
});

test('a refusal from the enforce hook leaves no freeze behind', () => {
  const workspace = writeWorkspace();
  const catalog = catalogAt(1);
  const plugins = {
    classify: () => 'frozen' as const,
    snapshot: () => [],
    enforce: () => {
      throw new Error('refused');
    },
  };
  const source = { workspace, workflow: gatedWorkflow(catalog), extensions: catalog, plugins };
  expect(() => writeWorkflowFreeze(workspace, source)).toThrow('refused');
  expect(readWorkflowFreeze(workspace)).toBeNull();
});
