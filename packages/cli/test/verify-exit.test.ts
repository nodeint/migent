import { writeFileSync } from 'node:fs';
import path from 'node:path';

import { AgentToolRunner } from '@nodeint/migent-engine';
import { expect, test } from 'vitest';

import { cliHooks } from '../src/hooks.ts';
import { main } from '../src/index.ts';
import { runMigrate } from '../src/migrate.ts';
import { capture, registryOf, removeWorkspace, ScriptedClient, writeFakeWorkflowWorkspace } from './support.ts';

const WORKFLOW = `\
schema_version: 8
id: gate
stages:
  - id: prepare
    verify: ["node -e \\"process.exit(1)\\""]
    depends_on: []
`;

// Pins AC1: exit 7 names the first-turn verify report on stderr.
test('a red verify-only stage exits 7 and prints the verify report path', async () => {
  const workspace = writeFakeWorkflowWorkspace({ gate: WORKFLOW });
  try {
    cliHooks.runner = new AgentToolRunner(registryOf({ fake: new ScriptedClient([]) }), 10);
    const result = await capture(() => main(['session', 'run', '--workflow', 'gate', '--task', 'go'], workspace));
    expect(result.value, result.stderr).toBe(7);
    expect(result.stderr).toContain(`verify: ${path.posix.join('executions', '0001-prepare--attempt-01', 'turns/01/verify.md')}\n`);
  } finally {
    removeWorkspace(workspace);
  }
});

const LEGACY_CONFIG = 'models:\n  g:\n    provider: grok\n    model: m\nroles:\n  developer:\n    default_model: g\n';

// Pins AC5: migrate refuses a workflow that breaks a verify rule, with today's message.
test.each([
  ['max_verify without verify', 'id: p\nstages:\n  - id: a\n    role: developer\n    max_verify: 2\n    depends_on: []\n', 'stages.a.max_verify requires verify.'],
  [
    'a verify stage that a sibling bypasses',
    'id: p\nstages:\n  - id: a\n    role: developer\n    verify: [t]\n    depends_on: []\n  - id: b\n    role: developer\n    depends_on: []\n',
    'stages.a.verify is not on every path to complete: b does not depend on a.',
  ],
])('migrate rejects %s', async (_name, workflow, message) => {
  const workspace = writeFakeWorkflowWorkspace({ p: workflow });
  try {
    writeFileSync(path.join(workspace, '.migent', 'config.yaml'), LEGACY_CONFIG, 'utf8');
    await expect(runMigrate(workspace, { assumeYes: true })).rejects.toThrow(message);
  } finally {
    removeWorkspace(workspace);
  }
});
