import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, test } from 'vitest';

import { COMPLETE, FAKE_CURSOR, FAKE_LOG, FAKE_SCRIPT, GROK_CONFIG, installScript, PROVIDER_BIN, tempWorkspace, writeWorkspace } from './support.ts';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'packages', 'cli', 'dist', 'index.js');
const WAIT_MS = 30_000;
const POLL_MS = 100;
/** Bound for one child to exit after it was signalled. Kept well inside the test deadline below. */
const EXIT_WAIT_MS = 5_000;
/** Bound for one `taskkill` of the bystander on Windows. */
const BYSTANDER_KILL_MS = 3_000;
/**
 * Budget of the negative test: the first kill (3 s), the exit wait (5 s) and the final kill (3 s) total 11 s.
 * The rest is headroom, and it stays below the 30 s Windows default.
 */
const EXIT_TEST_TIMEOUT_MS = 20_000;
/** The fixture writes this file, in the workspace, when the process holding the repair prompt starts. */
const REPAIR_MARKER = 'repair-prompt.json';

function env(workspace: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PATH: `${PROVIDER_BIN}${path.delimiter}${process.env.PATH ?? ''}`,
    MIGENT_FAKE_SCRIPT: path.join(workspace, FAKE_SCRIPT),
    MIGENT_FAKE_CURSOR: path.join(workspace, FAKE_CURSOR),
    MIGENT_FAKE_LOG: path.join(workspace, FAKE_LOG),
  };
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Ends one process and everything it started. A plain SIGKILL would leave a provider child running. */
function killTree(pid: number | undefined, timeoutMs: number = WAIT_MS): void {
  if (pid === undefined || !isAlive(pid)) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { timeout: timeoutMs });
  else process.kill(pid, 'SIGKILL');
}

async function waitFor(description: string, ready: () => boolean): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error(`Timed out after ${WAIT_MS} ms waiting for ${description}.`);
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

/** Resolves when `child` has exited. Rejects after `ms`. The timer and the listener are released either way. */
async function waitForExit(child: ChildProcess, ms: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    await once(child, 'exit', { signal: controller.signal });
  } catch (error) {
    if (controller.signal.aborted) throw new Error('The bystander did not exit.', { cause: error });
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function readJson(file: string): Record<string, unknown> {
  return JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
}

/**
 * An idle process standing in for another run's fake provider. Its command line names the fixture, so a cleanup
 * that matched processes by name would end it. This test never records its pid for cleanup of its own processes.
 */
function startBystander(): ChildProcess {
  const args = ['-e', 'setInterval(() => {}, 1000)', 'fake-provider.mjs'];
  return spawn(process.execPath, args, { stdio: 'ignore', windowsHide: true });
}

/**
 * Runs `body`, then every cleanup step, then ends the bystander. A step that throws cannot skip the steps after it
 * or the bystander's termination. The first error of `body` is the one that surfaces; cleanup errors surface
 * only when `body` succeeded. The bystander must still be alive once the owned steps have run, because it is not
 * this test's process.
 */
async function runWithCleanup(
  body: () => Promise<void>,
  steps: readonly (() => void | Promise<void>)[],
  bystander: ChildProcess,
): Promise<void> {
  const failures: unknown[] = [];
  let primary: { error: unknown } | null = null;
  try {
    await body();
  } catch (error) {
    primary = { error };
  }
  for (const step of steps) {
    try {
      await step();
    } catch (error) {
      failures.push(error);
    }
  }
  const survived = bystander.pid !== undefined && isAlive(bystander.pid);
  try {
    killTree(bystander.pid, BYSTANDER_KILL_MS);
  } catch (error) {
    failures.push(error);
  }
  if (!survived) failures.push(new Error('cleanup ended a process this test does not own'));
  if (primary !== null) throw primary.error;
  if (failures.length > 0) throw new AggregateError(failures, 'test cleanup failed');
}

// Pins AC2 and AC3: a process killed during a repair turn keeps the stored repair turn on the failed execution.
test('a process killed during a repair turn keeps its stored repair turn and session continue resumes the conversation', async () => {
  const workspace = tempWorkspace();
  const bystander = startBystander();
  let run: ChildProcess | null = null;
  let providerPid: number | undefined;
  await runWithCleanup(async () => {
    const script = path.join(workspace, 'gate.cjs');
    const counter = path.join(workspace, 'gate.count');
    writeFileSync(
      script,
      `const fs=require("fs");const f=${JSON.stringify(counter)};const n=fs.existsSync(f)?Number(fs.readFileSync(f,"utf8")):0;fs.writeFileSync(f,String(n+1));if(n<1)process.exit(1);`,
      'utf8',
    );
    const command = `"${process.execPath}" "${script}"`;
    writeWorkspace(workspace, GROK_CONFIG, {
      repair: `\
schema_version: 8
id: repair
artifacts:
  notes:
    file: notes.md
stages:
  - id: implement
    role: planner
    depends_on: []
    artifacts: [notes]
    verify:
      - ${JSON.stringify(command)}
`,
    });
    // Step 2 is the repair turn. It records its prompt, then hangs until the test ends it. Spare steps cover
    // the resumed run.
    const spare = Array.from({ length: 5 }, () => ({ text: COMPLETE }));
    installScript(workspace, [
      { text: COMPLETE },
      { text: COMPLETE, delay_ms: 60_000, record_prompt: REPAIR_MARKER },
      ...spare,
    ]);
    const child = spawn(process.execPath, [CLI, 'session', 'run', '--workflow', 'repair', '--task', 'Fix'], {
      cwd: workspace,
      env: env(workspace),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    run = child;
    const exited = new Promise<void>((resolve) => child.on('exit', () => resolve()));

    // The marker exists only once a provider process has received the repair prompt.
    const marker = path.join(workspace, REPAIR_MARKER);
    await waitFor('the provider to receive the repair prompt', () => existsSync(marker));
    const received = readJson(marker) as { pid: number; prompt: string };
    providerPid = received.pid;
    expect(received.prompt).toContain('## Verify failed\n\n1 of 3 red runs.');

    const sessions = path.join(workspace, '.migent', 'sessions');
    const [sessionId = ''] = readdirSync(sessions);
    const executions = path.join(sessions, sessionId, 'executions');
    const killedFile = path.join(executions, '0001-implement--attempt-01', 'execution.json');
    expect(readJson(killedFile)).toMatchObject({ turn_kind: 'repair', pending_turn: 2, status: 'running' });

    killTree(child.pid);
    await Promise.race([
      exited,
      new Promise((_resolve, reject) => setTimeout(() => reject(new Error('The killed CLI did not exit.')), WAIT_MS)),
    ]);
    expect(readJson(killedFile)).toMatchObject({ turn_kind: 'repair', pending_turn: 2 });

    const resumed = spawnSync(process.execPath, [CLI, 'session', 'continue', sessionId], {
      cwd: workspace,
      env: env(workspace),
      encoding: 'utf8',
      timeout: WAIT_MS,
    });
    expect(resumed.status, resumed.stdout + resumed.stderr).toBe(0);

    // Today the resume is a new execution that continues the same conversation after an abnormal exit.
    // Its repair counters start again, and its turn kind is continue.
    const resumedDirectory = path.join(executions, '0002-implement--attempt-02');
    expect(readJson(path.join(resumedDirectory, 'execution.json'))).toMatchObject({
      status: 'completed',
      turn_kind: 'continue',
      resumes_execution_id: '0001-implement--attempt-01',
      verify: { runs: 1, red: 0, last_result: 'pass' },
    });
    const killedResponse = path.join(executions, '0001-implement--attempt-01', 'response.md');
    expect(readFileSync(path.join(resumedDirectory, 'prompt.md'), 'utf8')).toContain(
      `## Continue stage\n\nThis stage runs again.\n\n## Previous attempt\n\nThe previous attempt of this stage ended abnormally: the provider process failed before the stage was accepted. Its response is \`${killedResponse}\`.`,
    );
    expect(readJson(killedFile)).toMatchObject({ status: 'failed', turn_kind: 'repair', pending_turn: 2 });
  }, [
    // Only processes this test started or recorded: the CLI tree and the provider that held the repair prompt.
    () => killTree(run?.pid),
    () => killTree(providerPid),
    () => rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }),
  ], bystander);
}, 120_000);

// A failing cleanup step must not skip the steps after it, keep the primary error, and still end the bystander.
test('a cleanup step that throws after an early failure still removes the workspace and ends the bystander', async () => {
  const workspace = tempWorkspace();
  const bystander = startBystander();
  const failure = runWithCleanup(
    () => Promise.reject(new Error('early failure')),
    [
      () => {
        throw new Error('first cleanup step failed');
      },
      () => rmSync(workspace, { recursive: true, force: true }),
    ],
    bystander,
  );
  await expect(failure).rejects.toThrow('early failure');
  expect(existsSync(workspace)).toBe(false);
  const { pid } = bystander;
  await waitFor('the bystander to end', () => pid === undefined || !isAlive(pid));
});

test('cleanup errors surface when the body succeeded, and the bystander is still ended', async () => {
  const bystander = startBystander();
  const failure = runWithCleanup(
    () => Promise.resolve(),
    [
      () => {
        throw new Error('workspace is locked');
      },
    ],
    bystander,
  );
  await expect(failure).rejects.toThrow('test cleanup failed');
  const { pid } = bystander;
  await waitFor('the bystander to end', () => pid === undefined || !isAlive(pid));
});

test('cleanup that ends a process the test does not own is reported', async () => {
  const bystander = startBystander();
  const { pid } = bystander;
  const failure = runWithCleanup(
    () => Promise.resolve(),
    [
      async () => {
        killTree(pid, BYSTANDER_KILL_MS);
        // A signalled POSIX child stays observable until it exits, so the survival check must follow its exit.
        await waitForExit(bystander, EXIT_WAIT_MS);
      },
    ],
    bystander,
  );
  const error: unknown = await failure.then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(AggregateError);
  expect((error as AggregateError).errors).toEqual([new Error('cleanup ended a process this test does not own')]);
}, EXIT_TEST_TIMEOUT_MS);
