import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { raiseCancellation, resetCancellation, VerifyRunner } from '@nodeint/migent-kernel';
import { createPluginRegistry } from '@nodeint/migent-plugins';
import { createWorkflowSession, SessionStore } from '@nodeint/migent-session';
import { afterEach, expect, test } from 'vitest';

import { executeNamedWorkflow } from '../src/index.ts';
import { pluginFreezeInput } from '../src/plugin-host/freeze.ts';
import { ageProviderEvents, FakeClient, registryOf, runnerWithPlugins, ScriptedClient, tempDir } from './support.ts';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A temp directory removed after the test, whether it passes or fails. */
function scratchDir(prefix: string): string {
  const root = tempDir(prefix);
  roots.push(root);
  return root;
}

/** The runner every case uses: the real first-party plugin registry beside a scripted provider. */
function runnerFor(provider: ScriptedClient, verifyRunner?: VerifyRunner): ReturnType<typeof runnerWithPlugins> {
  const runner = runnerWithPlugins(registryOf({ fake: provider }), 10);
  if (verifyRunner !== undefined) Object.assign(runner, { verifyRunner });
  return runner;
}

/** Runs `action` and returns what it wrote to stderr, with clock times replaced by `T`. */
async function withStderr(action: () => Promise<unknown>): Promise<string> {
  const lines: string[] = [];
  const write = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array) => {
    lines.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    await action();
  } finally {
    process.stderr.write = write;
  }
  return lines.join('').replace(/\d\d:\d\d:\d\d/g, 'T').replace(/ · \d+s · /g, ' · Ns · ');
}

function sessionStatus(workspace: string, sessionId: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path.join(sessionDirectory(workspace, sessionId), 'status.json'), 'utf8')) as Record<string, unknown>;
}

const CONFIG = `\
agents:
  fake:
    client:
      type: fake
    model: m1
roles:
  developer:
    agent: fake
`;

const OK = 'status: complete\n\ndone';
const RED = "node -e \"console.error('boom');process.exit(1)\"";
const GREEN = 'node -e "process.exit(0)"';

/** The response contract every conversation-opening prompt starts with. */
const CONTRACT = "# Migent workflow stage\n\n## Response contract\n\nWrite one JSON document to the handoff file (see Execution) before you finish. Migent reads only that file for the stage result. The response body is a free-form report for humans.\n\n```json\n{\"schema_version\":1,\"status\":\"complete\",\"summary\":\"One-line report.\"}\n{\"schema_version\":1,\"status\":\"blocked\",\"blocker\":\"What stops you.\"}\n{\"schema_version\":1,\"status\":\"question\",\"questions\":[{\"question\":\"Which option?\",\"context\":\"Why you need to know.\",\"selection\":\"single\",\"recommended\":[\"A\"],\"options\":[{\"label\":\"First choice\",\"description\":\"Optional detail.\"},{\"label\":\"Second choice\"}]}]}\n```\n\nEach line above is a separate example; write exactly one document. `status` is complete | question | blocked. `selection` is `single` or `multiple`.\n\n| Status | Meaning |\n| :--- | :--- |\n| `complete` | The stage's work is finished, artifact written. `summary` is optional. |\n| `question` | You need a human answer to continue. |\n| `blocked` | An obstacle you cannot resolve in this turn. `blocker` is required. |\n\n## Asking questions\n\nUse `status: question` in the handoff file. Keep choices out of the report body.\n\n- Each question needs 2–26 options.\n- Omit IDs: Migent letters options A, B, C… and numbers questions 1, 2, 3… in order.\n- Optional: `description` on an option; `recommended` on a question, a list of option letters (at most one for `single`).\n- Free-text answers are always allowed.\n- Several questions are allowed; all must be answered before the stage continues.\n- Present choices neutrally. Never decide on the human's behalf.\n\n";

function workspaceWith(workflow: string): string {
  const workspace = scratchDir('migent-verify-baseline-');
  mkdirSync(path.join(workspace, '.migent', 'workflows'), { recursive: true });
  writeFileSync(path.join(workspace, '.migent', 'config.yaml'), CONFIG, 'utf8');
  writeFileSync(path.join(workspace, '.migent', 'workflows', 'wf.yaml'), workflow, 'utf8');
  return workspace;
}

function twoStageWorkflow(prepare: string, maxVerify: number, roleVerify = RED): string {
  return `\
schema_version: 2
id: wf
stages:
  - id: prepare
    verify: [${JSON.stringify(prepare)}]
    depends_on: []
  - id: implement
    role: developer
    depends_on: [prepare]
    max_verify: ${maxVerify}
    verify: [${JSON.stringify(roleVerify)}]
    produces: { artifact: notes.md }
outputs:
  - name: notes
    from_stage: implement
    artifact: notes.md
`;
}

function sessionDirectory(workspace: string, sessionId: string): string {
  return path.join(workspace, '.migent', 'sessions', sessionId);
}

function executionRecord(workspace: string, sessionId: string, executionId: string): Record<string, unknown> {
  const file = path.join(sessionDirectory(workspace, sessionId), 'executions', executionId, 'execution.json');
  return JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
}

interface LoggedEvent {
  event: string;
  details?: Record<string, unknown>;
  data?: Record<string, unknown>;
}

function eventLog(workspace: string, sessionId: string): LoggedEvent[] {
  return readFileSync(path.join(sessionDirectory(workspace, sessionId), 'events.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as LoggedEvent);
}

// Pins AC1 and AC3: events, payloads, and report files of a red verify-only stage.
test('a red verify-only stage records verify.started then verify.failed with the report path', async () => {
  const workspace = workspaceWith(twoStageWorkflow(RED, 1));
  const runner = runnerFor(new ScriptedClient([OK], ['# n\n']));
  const result = await executeNamedWorkflow(workspace, { workflowId: 'wf', task: 'go' }, runner);
  const verifyEvents = eventLog(workspace, result.sessionId).filter((event) => event.event.startsWith('verify.'));
  expect(verifyEvents.map((event) => event.event)).toEqual(['verify.started', 'verify.failed']);
  expect(verifyEvents[0]?.details).toEqual({ turn: 1, commands: [RED] });
  expect(verifyEvents[1]?.details).toEqual({
    turn: 1,
    command: RED,
    status: 'fail',
    exit_code: 1,
    report: 'turns/01/verify.md',
  });
  const record = executionRecord(workspace, result.sessionId, '0001-prepare--attempt-01');
  expect(record.error).toBe(`Verify failed: ${RED}`);
  expect(record.failure_reason).toBe('verify_failed');
});

// Pins AC1 and AC2: exhaustion state, then the same-conversation resume prompt.
test('an exhausted role stage keeps its counters, then resumes the conversation with the last report', async () => {
  const workspace = workspaceWith(twoStageWorkflow(GREEN, 2));
  const provider = new ScriptedClient([OK, OK, OK, OK], ['# n\n', null, null, null]);
  const runner = runnerFor(provider);
  const sessionId = createWorkflowSession(workspace, 'wf', { task: 'go' });
  const first = await executeNamedWorkflow(workspace, { workflowId: 'wf', sessionId }, runner);
  expect(first.code).toBe(6);
  expect(first.stopReason).toBe('verify_exhausted');

  const exhausted = executionRecord(workspace, first.sessionId, '0002-implement--attempt-01');
  expect(exhausted).toMatchObject({
    status: 'failed',
    turns: 2,
    turn_kind: 'repair',
    pending_turn: 2,
    error: 'Verify failed 2 times.',
    failure_reason: 'verify_exhausted',
    verify: { runs: 2, red: 2, max_verify: 2, last_result: 'fail', last_report: 'turns/02/verify.md' },
  });

  const session = sessionDirectory(workspace, first.sessionId);
  const executions = path.join(session, 'executions');
  expect(provider.calls[1]?.prompt).toBe(
    [
      '## Verify failed',
      '',
      '1 of 2 red runs.',
      '',
      `- Stage artifact: \`${path.join(executions, '0002-implement--attempt-01', 'artifacts', 'notes.md')}\` (update it if your fix changes it)`,
      '',
      '### Report',
      '',
      'verify: fail',
      'run: 1',
      'red: 1 of 2',
      '',
      'commands:',
      `- [fail] ${RED}`,
      '  exit_code: 1',
      '  log: turns/01/commands/01.log',
      '',
      `tail of ${RED} (last 200 lines):`,
      '```',
      'boom',
      '```',
      '',
      '',
      '## Execution',
      '',
      `- Task: \`${path.join(session, 'task.md')}\``,
      `- Session dir: \`${session}\` (shared session files)`,
      `- Handoff file: \`${path.join(executions, '0002-implement--attempt-01', 'handoff.json')}\``,
      `- Artifacts: \`${path.join(executions, '0002-implement--attempt-01', 'artifacts')}\``,
      '',
      '## Do',
      '',
      'Fix the verify failure above, then rewrite the handoff file.',
      'Write the artifact as `notes.md` in the artifacts directory.',
      'Same response contract and stage instructions as before: write the handoff file with `status` complete | question | blocked.',
    ].join('\n'),
  );

  const second = await executeNamedWorkflow(workspace, { workflowId: 'wf', sessionId: first.sessionId, resetRevisions: true }, runner);
  expect(second.code).toBe(6);
  const resumed = executionRecord(workspace, first.sessionId, '0003-implement--attempt-02');
  expect(resumed.resumes_execution_id).toBe('0002-implement--attempt-01');
  // The resume reply opens with the full contract, so it ends without the "same contract as before" line.
  const resumePrompt = provider.calls[2]?.prompt ?? '';
  expect(provider.calls[2]?.agentId).toBe('native-session-1');
  const resumedDirectory = path.join(executions, '0003-implement--attempt-02');
  expect(resumePrompt).toBe(
    CONTRACT + [
      '## Verify failed',
      '',
      '2 of 2 red runs.',
      '',
      '### Report',
      '',
      'verify: fail',
      'run: 2',
      'red: 2 of 2',
      '',
      'commands:',
      `- [fail] ${RED}`,
      '  exit_code: 1',
      '  log: turns/02/commands/01.log',
      '',
      `tail of ${RED} (last 200 lines):`,
      '```',
      'boom',
      '```',
      '',
      '',
      '## Execution',
      '',
      `- Task: \`${path.join(session, 'task.md')}\``,
      `- Session dir: \`${session}\` (shared session files)`,
      `- Handoff file: \`${path.join(resumedDirectory, 'handoff.json')}\``,
      `- Artifacts: \`${path.join(resumedDirectory, 'artifacts')}\``,
      '',
      '## Do',
      '',
      'Fix the verify failure above, then rewrite the handoff file.',
      'Write the artifact as `notes.md` in the artifacts directory.',
    ].join('\n'),
  );
});

// Pins AC1: the stage-start section and the dependency line of a verify-only upstream.
test('the stage prompt lists the verify commands and the upstream verify report', async () => {
  const workspace = workspaceWith(twoStageWorkflow(GREEN, 2));
  const provider = new ScriptedClient([OK], ['# n\n']);
  const runner = runnerFor(provider);
  const result = await executeNamedWorkflow(workspace, { workflowId: 'wf', task: 'go' }, runner);
  const prompt = provider.calls[0]?.prompt ?? '';
  expect(prompt).toContain(
    `### Verify\n\nAfter \`status: complete\`, Migent runs these commands in order. Completion counts only if all exit 0; otherwise you get the report and fix it here.\n\n- \`${RED}\`\n`,
  );
  const upstream = path.join(
    sessionDirectory(workspace, result.sessionId),
    'executions',
    '0001-prepare--attempt-01',
    'artifacts',
    'verify.md',
  );
  expect(prompt).toContain(`- prepare verify report: \`${upstream}\``);
});

function failureReport(workspace: string, sessionId: string, executionId: string): string {
  return readFileSync(
    path.join(sessionDirectory(workspace, sessionId), 'executions', executionId, 'failure.md'),
    'utf8',
  );
}

// Pins AC1: an exhausted role stage links the report its progress points at.
test('the failure report of an exhausted role stage links the last verify report', async () => {
  const workspace = workspaceWith(twoStageWorkflow(GREEN, 2));
  const runner = runnerFor(new ScriptedClient([OK, OK], ['# n\n', null]));
  const result = await executeNamedWorkflow(workspace, { workflowId: 'wf', task: 'go' }, runner);
  expect(failureReport(workspace, result.sessionId, '0002-implement--attempt-01')).toContain(
    '## Verify\n\nSee [`turns/02/verify.md`](turns/02/verify.md).\n',
  );
});

// Pins AC1: without a recorded pointer, a declared failure reason falls back to the first turn's report.
test('the failure report of a red verify-only stage links the first turn report', async () => {
  const workspace = workspaceWith(twoStageWorkflow(RED, 1));
  const runner = runnerFor(new ScriptedClient([OK], ['# n\n']));
  const result = await executeNamedWorkflow(workspace, { workflowId: 'wf', task: 'go' }, runner);
  expect(failureReport(workspace, result.sessionId, '0001-prepare--attempt-01')).toContain(
    '## Verify\n\nSee [`turns/01/verify.md`](turns/01/verify.md).\n',
  );
});

const FRESH_CONFIG = `${CONFIG}plugins:
  prompt_cache_ttl:
    policies:
      fake:
        match: { client: fake }
        cache_ttl: 1s
        on_expired: fresh
`;

function ageAll(workspace: string, sessionId: string): void {
  for (const row of new SessionStore(workspace).executionSnapshots(sessionId)) {
    const file = path.join(sessionDirectory(workspace, sessionId), 'executions', row.executionId, 'execution.json');
    const metadata = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    writeFileSync(file, JSON.stringify({ ...metadata, completed_at: '2026-01-01T00:00:00.000+00:00' }));
    ageProviderEvents(file);
  }
}

// Pins AC2: an expired conversation restarts with the full stage prompt followed by the repair prompt.
test('an exhausted role stage resumed after the cache TTL sends the stage prompt then the repair prompt', async () => {
  const workspace = workspaceWith(twoStageWorkflow(GREEN, 1));
  writeFileSync(path.join(workspace, '.migent', 'config.yaml'), FRESH_CONFIG, 'utf8');
  const sessionId = createWorkflowSession(workspace, 'wf', {
    task: 'go',
    plugins: pluginFreezeInput(createPluginRegistry(), registryOf({ fake: new FakeClient('fake', 'fake') })),
  });
  const provider = new ScriptedClient([OK, OK], ['# n\n', '# n\n']);
  const runner = runnerWithPlugins(registryOf({ fake: provider }), 10);
  const first = await executeNamedWorkflow(workspace, { workflowId: 'wf', sessionId }, runner);
  expect(first.code).toBe(6);
  ageAll(workspace, sessionId);
  const second = await executeNamedWorkflow(workspace, { workflowId: 'wf', sessionId, resetRevisions: true }, runner);
  expect(second.code).toBe(6);
  const session = sessionDirectory(workspace, sessionId);
  const executions = path.join(session, 'executions');
  const resumed = path.join(executions, '0003-implement--attempt-02');
  const prompt = provider.calls[1]?.prompt ?? '';
  expect(provider.calls[1]?.agentId).toBeNull();
  expect(prompt.slice(0, prompt.indexOf('## Stage: implement'))).toBe(CONTRACT);
  expect(prompt.slice(prompt.indexOf('## Stage: implement'))).toBe(
    [
      '## Stage: implement (role: developer)',
      '',
      '### Verify',
      '',
      'After `status: complete`, Migent runs these commands in order. Completion counts only if all exit 0; otherwise you get the report and fix it here.',
      '',
      `- \`${RED}\``,
      '',
      '## Upstream artifacts',
      '',
      `- prepare verify report: \`${path.join(executions, '0001-prepare--attempt-01', 'artifacts', 'verify.md')}\``,
      '',
      '## Verify failed',
      '',
      '1 of 1 red runs.',
      '',
      '### Report',
      '',
      'verify: fail',
      'run: 1',
      'red: 1 of 1',
      '',
      'commands:',
      `- [fail] ${RED}`,
      '  exit_code: 1',
      '  log: turns/01/commands/01.log',
      '',
      `tail of ${RED} (last 200 lines):`,
      '```',
      'boom',
      '```',
      '',
      '',
      '## Execution',
      '',
      `- Task: \`${path.join(session, 'task.md')}\``,
      `- Session dir: \`${session}\` (shared session files)`,
      `- Handoff file: \`${path.join(resumed, 'handoff.json')}\``,
      `- Artifacts: \`${path.join(resumed, 'artifacts')}\``,
      '',
      '## Do',
      '',
      'Read the task, then carry out the stage.',
      'Write the artifact as `notes.md` in the artifacts directory.',
    ].join('\n'),
  );
});

function roleWorkflow(verify: string, maxVerify = 3): string {
  return `\
id: wf
stages:
  - id: implement
    role: developer
    max_verify: ${maxVerify}
    produces: { artifact: notes.md }
    verify: [${JSON.stringify(verify)}]
completion:
  stage: implement
`;
}

interface Observed {
  result: Awaited<ReturnType<typeof executeNamedWorkflow>>;
  stderr: string;
}

async function observe(workspace: string, runner: ReturnType<typeof runnerFor>): Promise<Observed> {
  let result: Observed['result'] | undefined;
  const stderr = await withStderr(async () => {
    result = await executeNamedWorkflow(workspace, { workflowId: 'wf', task: 'go' }, runner);
  });
  if (result === undefined) throw new Error('the workflow run returned no result');
  return { result, stderr };
}

/** Event names and payloads of the verify and execution events, in log order. */
function verifyTimeline(workspace: string, sessionId: string): [string, unknown][] {
  return eventLog(workspace, sessionId)
    .filter((event) => /^(verify|execution)\./.test(event.event) && event.event !== 'execution.started')
    .map((event) => [event.event, event.details ?? event.data]);
}

function failsOnce(command: string): string {
  const directory = scratchDir('migent-verify-baseline-count-');
  const script = path.join(directory, 'gate.cjs');
  const count = path.join(directory, 'gate.count');
  writeFileSync(
    script,
    `const fs=require("fs");const f=${JSON.stringify(count)};const n=fs.existsSync(f)?Number(fs.readFileSync(f,"utf8")):0;fs.writeFileSync(f,String(n+1));if(n<1){console.error("boom");process.exit(1);}${command}`,
    'utf8',
  );
  return `"${process.execPath}" "${script}"`;
}

function executionDirectory(workspace: string, sessionId: string, executionId: string): string {
  return path.join(sessionDirectory(workspace, sessionId), 'executions', executionId);
}

/** The text of a turn's verify report, or of the report published to the artifacts directory. */
function reportFile(workspace: string, sessionId: string, executionId: string, relative: string): string {
  return readFileSync(path.join(executionDirectory(workspace, sessionId, executionId), relative), 'utf8');
}

function hasReportFile(workspace: string, sessionId: string, executionId: string, relative: string): boolean {
  return existsSync(path.join(executionDirectory(workspace, sessionId, executionId), relative));
}

/** The report a verify run writes when its shell cannot start: a failed header and no command lines. */
function infraReport(red: number, max: number): string {
  return `verify: fail\nrun: 1\nred: ${red} of ${max}\n\ncommands:\n`;
}

const CLEAN_EXECUTION = { outcome: null, failure_reason: null, error: null, session_status: 'active' };
const COMPLETED_EXECUTION = { ...CLEAN_EXECUTION, outcome: { status: 'complete' }, session_status: 'completed' };

// Pins AC1 and AC3: the green role-stage row, with events, stderr, and status.json.
test('a green role stage records verify.started then verify.passed and counts one clean run', async () => {
  const workspace = workspaceWith(roleWorkflow(GREEN));
  const { result, stderr } = await observe(workspace, runnerFor(new ScriptedClient([OK], ['# n\n'])));
  expect(result.code).toBe(0);
  expect(verifyTimeline(workspace, result.sessionId)).toEqual([
    ['execution.running', CLEAN_EXECUTION],
    ['verify.started', { turn: 1, commands: [GREEN] }],
    ['verify.passed', { turn: 1, report: 'turns/01/verify.md' }],
    ['execution.completed', COMPLETED_EXECUTION],
  ]);
  expect(stderr).toBe(
    '[migent] session_id: 1\n[migent] stage implement · attempt 1 · T · fake/m1 (default).\n[migent] stage implement · attempt 1 · Ns · complete.\n',
  );
  expect(sessionStatus(workspace, result.sessionId)).toMatchObject({
    status: 'completed',
    latest_execution_id: '0001-implement--attempt-01',
    latest_execution_status: 'completed',
    latest_stage_id: 'implement',
    completion_method: 'agent',
  });
  expect(executionRecord(workspace, result.sessionId, '0001-implement--attempt-01')).toMatchObject({
    status: 'completed',
    turns: 1,
    verify: { runs: 1, red: 0, max_verify: 3, last_result: 'pass', last_report: 'turns/01/verify.md' },
  });
  const passReport = `verify: pass\nrun: 1\nred: 0 of 3\n\ncommands:\n- [pass] ${GREEN}\n  exit_code: 0\n  log: turns/01/commands/01.log\n`;
  const green = '0001-implement--attempt-01';
  expect(reportFile(workspace, result.sessionId, green, 'turns/01/verify.md')).toBe(passReport);
  expect(reportFile(workspace, result.sessionId, green, 'artifacts/verify.md')).toBe(passReport);
});

// Pins AC1 and AC3: a red run below the limit repairs in the same execution and reports the red count.
test('a red role run below the limit emits verify.failed with the red count, then a green repair passes', async () => {
  const command = failsOnce('');
  const workspace = workspaceWith(roleWorkflow(command));
  const { result, stderr } = await observe(workspace, runnerFor(new ScriptedClient([OK, OK], ['# n\n', null])));
  expect(result.code).toBe(0);
  expect(verifyTimeline(workspace, result.sessionId)).toEqual([
    ['execution.running', CLEAN_EXECUTION],
    ['verify.started', { turn: 1, commands: [command] }],
    ['verify.failed', { turn: 1, red: 1, max_verify: 3, command, status: 'fail', exit_code: 1, report: 'turns/01/verify.md' }],
    ['verify.started', { turn: 2, commands: [command] }],
    ['verify.passed', { turn: 2, report: 'turns/02/verify.md' }],
    ['execution.completed', COMPLETED_EXECUTION],
  ]);
  expect(stderr).toBe(
    `[migent] session_id: 1\n[migent] stage implement · attempt 1 · T · fake/m1 (default).\n[T] ${command} failed\n[migent] stage implement · attempt 1 · Ns · complete.\n`,
  );
  expect(executionRecord(workspace, result.sessionId, '0001-implement--attempt-01')).toMatchObject({
    status: 'completed',
    turns: 2,
    turn_kind: 'repair',
    verify: { runs: 2, red: 1, max_verify: 3, last_result: 'pass', last_report: 'turns/02/verify.md' },
  });
  const id = '0001-implement--attempt-01';
  expect(reportFile(workspace, result.sessionId, id, 'turns/01/verify.md')).toBe(
    `verify: fail\nrun: 1\nred: 1 of 3\n\ncommands:\n- [fail] ${command}\n  exit_code: 1\n  log: turns/01/commands/01.log\n\ntail of ${command} (last 200 lines):\n\`\`\`\nboom\n\`\`\`\n`,
  );
  const passReport = `verify: pass\nrun: 2\nred: 1 of 3\n\ncommands:\n- [pass] ${command}\n  exit_code: 0\n  log: turns/02/commands/01.log\n`;
  expect(reportFile(workspace, result.sessionId, id, 'turns/02/verify.md')).toBe(passReport);
  expect(reportFile(workspace, result.sessionId, id, 'artifacts/verify.md')).toBe(passReport);
  expect(sessionStatus(workspace, result.sessionId)).toMatchObject({
    status: 'completed',
    latest_execution_id: id,
    latest_execution_status: 'completed',
    completion_method: 'agent',
  });
});

// Pins AC1, AC2 and AC3: the exhausting run still emits verify.failed, then the execution fails with the reason.
test('an exhausting role run emits verify.failed on every red run, then fails with verify_exhausted', async () => {
  const workspace = workspaceWith(roleWorkflow(RED, 2));
  const { result, stderr } = await observe(workspace, runnerFor(new ScriptedClient([OK, OK], ['# n\n', null])));
  expect(result.code).toBe(6);
  const timeline = verifyTimeline(workspace, result.sessionId).filter(([name]) => name !== 'verify.passed');
  expect(timeline.slice(-5)).toEqual([
    ['verify.started', { turn: 1, commands: [RED] }],
    ['verify.failed', { turn: 1, red: 1, max_verify: 2, command: RED, status: 'fail', exit_code: 1, report: 'turns/01/verify.md' }],
    ['verify.started', { turn: 2, commands: [RED] }],
    ['verify.failed', { turn: 2, red: 2, max_verify: 2, command: RED, status: 'fail', exit_code: 1, report: 'turns/02/verify.md' }],
    ['execution.failed', { ...CLEAN_EXECUTION, failure_reason: 'verify_exhausted', error: 'Verify failed 2 times.' }],
  ]);
  expect(stderr).toContain(`[T] ${RED} failed\n[T] ${RED} failed\n[migent] stage implement · attempt 1 · Ns · failed.\n`);
  expect(sessionStatus(workspace, result.sessionId)).toMatchObject({
    status: 'active',
    latest_execution_id: '0001-implement--attempt-01',
    latest_execution_status: 'failed',
    latest_stage_id: 'implement',
  });
});

// Pins AC1 and AC3: an infra error is a generic stage failure with no verify.failed event and no reason.
test('a verify shell that cannot start fails the role stage with no verify.failed and no failure reason', async () => {
  const workspace = workspaceWith(roleWorkflow('exit 0'));
  const runner = runnerFor(new ScriptedClient([OK], ['# n\n']), new VerifyRunner(1, '/nonexistent/sh'));
  const { result, stderr } = await observe(workspace, runner);
  expect(result.code).toBe(3);
  expect(result.stopReason).toBe('stage_failed');
  expect(verifyTimeline(workspace, result.sessionId)).toEqual([
    ['execution.running', CLEAN_EXECUTION],
    ['verify.started', { turn: 1, commands: ['exit 0'] }],
    ['execution.failed', { ...CLEAN_EXECUTION, error: 'Unable to start the verify shell for: exit 0' }],
  ]);
  expect(stderr).toBe(
    '[migent] session_id: 1\n[migent] stage implement · attempt 1 · T · fake/m1 (default).\n[migent] stage implement · attempt 1 · Ns · complete.\n',
  );
  expect(sessionStatus(workspace, result.sessionId)).toMatchObject({
    status: 'active',
    latest_execution_status: 'failed',
    latest_stage_id: 'implement',
  });
  const record = executionRecord(workspace, result.sessionId, '0001-implement--attempt-01');
  expect(record).toMatchObject({
    status: 'failed',
    error: 'Unable to start the verify shell for: exit 0',
    verify: { runs: 1, red: 0, max_verify: 3, last_result: 'fail', last_report: 'turns/01/verify.md' },
  });
  expect(record).not.toHaveProperty('failure_reason');
  const id = '0001-implement--attempt-01';
  expect(reportFile(workspace, result.sessionId, id, 'turns/01/verify.md')).toBe(infraReport(1, 3));
  expect(hasReportFile(workspace, result.sessionId, id, 'artifacts/verify.md')).toBe(false);
});

// Pins AC1 and AC3: the green verify-only row, with the verdict payload, stderr, and the published report.
test('a green verify-only stage emits verify.passed and publishes verify.md before the role stage starts', async () => {
  const workspace = workspaceWith(twoStageWorkflow(GREEN, 1, GREEN));
  const { result, stderr } = await observe(workspace, runnerFor(new ScriptedClient([OK], ['# n\n'])));
  expect(result.code).toBe(0);
  expect(verifyTimeline(workspace, result.sessionId).slice(0, 3)).toEqual([
    ['verify.started', { turn: 1, commands: [GREEN] }],
    ['verify.passed', { turn: 1, report: 'turns/01/verify.md' }],
    ['execution.completed', { ...COMPLETED_EXECUTION, session_status: 'active' }],
  ]);
  expect(stderr.startsWith('[migent] session_id: 1\n[migent] stage prepare · attempt 1 · T · verify (1 command).\n[migent] stage prepare · attempt 1 · Ns · complete.\n')).toBe(true);
  const passReport = `verify: pass\nrun: 1\nred: 0 of 1\n\ncommands:\n- [pass] ${GREEN}\n  exit_code: 0\n  log: turns/01/commands/01.log\n`;
  const id = '0001-prepare--attempt-01';
  expect(reportFile(workspace, result.sessionId, id, 'turns/01/verify.md')).toBe(passReport);
  expect(reportFile(workspace, result.sessionId, id, 'artifacts/verify.md')).toBe(passReport);
});

// Pins AC1 and AC3: the red verify-only row, with stderr and status.json.
test('a red verify-only stage prints the failed command, fails the stage, and leaves the session active', async () => {
  const workspace = workspaceWith(twoStageWorkflow(RED, 1));
  const { result, stderr } = await observe(workspace, runnerFor(new ScriptedClient([OK], ['# n\n'])));
  expect(result.code).toBe(7);
  expect(verifyTimeline(workspace, result.sessionId)).toEqual([
    ['verify.started', { turn: 1, commands: [RED] }],
    ['verify.failed', { turn: 1, command: RED, status: 'fail', exit_code: 1, report: 'turns/01/verify.md' }],
    ['execution.failed', { ...CLEAN_EXECUTION, failure_reason: 'verify_failed', error: `Verify failed: ${RED}` }],
  ]);
  expect(stderr).toBe(
    `[migent] session_id: 1\n[migent] stage prepare · attempt 1 · T · verify (1 command).\n[T] ${RED} failed\n[migent] stage prepare · attempt 1 · Ns · verify_failed.\n`,
  );
  expect(sessionStatus(workspace, result.sessionId)).toMatchObject({
    status: 'active',
    latest_execution_id: '0001-prepare--attempt-01',
    latest_execution_status: 'failed',
    latest_stage_id: 'prepare',
  });
});

// Pins AC1 and AC3: a verify-only infra error is verify.failed with null fields and a generic stderr line.
test('a verify shell that cannot start fails a verify-only stage as verify_failed with null command fields', async () => {
  const workspace = workspaceWith(twoStageWorkflow(GREEN, 1));
  const runner = runnerFor(new ScriptedClient([OK], ['# n\n']), new VerifyRunner(1, '/nonexistent/sh'));
  const { result, stderr } = await observe(workspace, runner);
  expect(result.code).toBe(7);
  expect(verifyTimeline(workspace, result.sessionId)).toEqual([
    ['verify.started', { turn: 1, commands: [GREEN] }],
    ['verify.failed', { turn: 1, command: null, status: null, exit_code: null, report: 'turns/01/verify.md' }],
    [
      'execution.failed',
      { ...CLEAN_EXECUTION, failure_reason: 'verify_failed', error: `Unable to start the verify shell for: ${GREEN}` },
    ],
  ]);
  expect(stderr).toContain('[T] verify failed\n');
  expect(executionRecord(workspace, result.sessionId, '0001-prepare--attempt-01')).toMatchObject({
    status: 'failed',
    failure_reason: 'verify_failed',
  });
  const id = '0001-prepare--attempt-01';
  expect(reportFile(workspace, result.sessionId, id, 'turns/01/verify.md')).toBe(infraReport(1, 1));
  expect(hasReportFile(workspace, result.sessionId, id, 'artifacts/verify.md')).toBe(false);
  expect(sessionStatus(workspace, result.sessionId)).toMatchObject({
    status: 'active',
    latest_execution_id: id,
    latest_execution_status: 'failed',
    latest_stage_id: 'prepare',
  });
});

interface Hold {
  command: string;
  pidFile: string;
}

/** A verify command that records its pid, then idles; `cancelOnceHeld` raises a cancellation once it runs. */
function holdingCommand(): Hold {
  const directory = scratchDir('migent-verify-baseline-hold-');
  const pidFile = path.join(directory, 'pid');
  const script = path.join(directory, 'hold.cjs');
  writeFileSync(script, `require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 30_000);`, 'utf8');
  return { command: `"${process.execPath}" "${script}"`, pidFile };
}

function cancelOnceHeld(pidFile: string): () => void {
  const timer = setInterval(() => {
    if (!existsSync(pidFile) || readFileSync(pidFile, 'utf8').trim() === '') return;
    clearInterval(timer);
    try {
      raiseCancellation(15);
    } catch {
      // The waiters were woken; the throw is for signal handlers.
    }
  }, 50);
  return () => {
    clearInterval(timer);
    resetCancellation();
  };
}

interface CancelledRun {
  workspace: string;
  observed: Observed;
  command: string;
}

async function cancelledRun(workflow: (command: string) => string): Promise<CancelledRun> {
  const hold = holdingCommand();
  const workspace = workspaceWith(workflow(hold.command));
  const release = cancelOnceHeld(hold.pidFile);
  try {
    return { workspace, observed: await observe(workspace, runnerFor(new ScriptedClient([OK], ['# n\n']))), command: hold.command };
  } finally {
    release();
  }
}

// Pins AC3: a cancelled role-stage verify leaves verify.started, no verdict, and the cancelled writes.
test('a cancellation during a role-stage verify leaves verify.started, no verdict, and the cancelled writes', async () => {
  const { workspace, observed, command } = await cancelledRun((hold) => roleWorkflow(hold));
  const { result, stderr } = observed;
  expect(result.code).toBe(130);
  expect(verifyTimeline(workspace, result.sessionId)).toEqual([
    ['execution.running', CLEAN_EXECUTION],
    ['verify.started', { turn: 1, commands: [command] }],
    ['execution.cancelled', { ...CLEAN_EXECUTION, session_status: 'cancelled' }],
  ]);
  expect(eventLog(workspace, result.sessionId).find((event) => event.event === 'session.cancelled')?.data).toEqual({ from: 'active', reason: 'cancelled' });
  expect(stderr).toContain('[migent] Execution 0001-implement--attempt-01 marked cancelled.\n[migent] Received signal 15.\n');
  expect(sessionStatus(workspace, result.sessionId)).toMatchObject({
    status: 'cancelled',
    latest_execution_status: 'cancelled',
    latest_stage_id: 'implement',
    terminal_execution_id: '0001-implement--attempt-01',
  });
  expect(executionRecord(workspace, result.sessionId, '0001-implement--attempt-01').status).toBe('cancelled');
}, 30_000);

// Pins AC3: a cancelled verify-only stage leaves the same writes and no verdict.
test('a cancellation during a verify-only stage leaves verify.started, no verdict, and the cancelled writes', async () => {
  const { workspace, observed, command } = await cancelledRun((hold) => twoStageWorkflow(hold, 1));
  const { result, stderr } = observed;
  expect(result.code).toBe(130);
  expect(verifyTimeline(workspace, result.sessionId)).toEqual([
    ['verify.started', { turn: 1, commands: [command] }],
    ['execution.cancelled', { ...CLEAN_EXECUTION, session_status: 'cancelled' }],
  ]);
  expect(eventLog(workspace, result.sessionId).find((event) => event.event === 'session.cancelled')?.data).toEqual({ from: 'active', reason: 'cancelled' });
  expect(stderr).toContain('[migent] Execution 0001-prepare--attempt-01 marked cancelled.\n[migent] Received signal 15.\n');
  expect(sessionStatus(workspace, result.sessionId)).toMatchObject({
    status: 'cancelled',
    latest_execution_status: 'cancelled',
    latest_stage_id: 'prepare',
    terminal_execution_id: '0001-prepare--attempt-01',
  });
  expect(executionRecord(workspace, result.sessionId, '0001-prepare--attempt-01').status).toBe('cancelled');
}, 30_000);
