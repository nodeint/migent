// Fake codex and grok CLIs for integration tests. bin/<name> (POSIX) and bin/<name>.cmd
// (Windows) run this file with the provider name first, so tests go through the same PATH
// lookup and spawn path as the real CLIs.
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

const [provider, ...args] = process.argv.slice(2);

// `provider.stage_started` runs `<cli> --version` once per provider. That probe is not a turn:
// consuming a scripted step or appending the invocation log shifts every later assertion.
if (args.length === 1 && args[0] === "--version") {
  const versions = { grok: "grok 1.0.62", codex: "codex-cli 0.163.0" };
  process.stdout.write(`${versions[provider] ?? provider}\n`);
  process.exit(0);
}

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function withCursorLock(cursor, fn) {
  const lock = `${cursor}.lock`;
  for (let tries = 0; ; tries += 1) {
    try {
      closeSync(openSync(lock, "wx"));
      break;
    } catch (error) {
      if (error.code !== "EEXIST" || tries > 500) throw error;
      sleepMs(10);
    }
  }
  try {
    return fn();
  } finally {
    unlinkSync(lock);
  }
}

function promptStage(prompt) {
  const match = /^## Stage: (\S+)/m.exec(prompt);
  return match ? match[1] : "";
}

// A later visit is only the "Continue stage" message. Several of those prompts match, so claim one
// running execution inside the cursor lock. The lowest order is claimed first.
function continuationMatches(prompt) {
  const cwd = argAfter("--cwd") || process.cwd();
  const sessions = path.join(cwd, ".migent", "sessions");
  if (!existsSync(sessions)) return [];
  const matches = [];
  for (const session of readdirSync(sessions)) {
    const executions = path.join(sessions, session, "executions");
    if (!existsSync(executions)) continue;
    for (const id of readdirSync(executions)) {
      const directory = path.join(executions, id);
      let meta;
      try {
        meta = JSON.parse(readFileSync(path.join(directory, "execution.json"), "utf8"));
      } catch {
        continue;
      }
      if (!meta || meta.status !== "running" || typeof meta.stage_id !== "string") continue;
      let saved = "";
      try {
        saved = readFileSync(path.join(directory, "prompt.md"), "utf8");
      } catch {
        continue;
      }
      if (saved !== prompt) continue;
      matches.push({
        stage: meta.stage_id,
        order: Number(meta.execution_order) || 0,
        id: typeof meta.execution_id === "string" ? meta.execution_id : id,
      });
    }
  }
  matches.sort((left, right) => left.order - right.order || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  return matches;
}

function takeStep(prompt) {
  const script = process.env.MIGENT_FAKE_SCRIPT;
  if (!script) return {};
  const steps = JSON.parse(readFileSync(script, "utf8"));
  if (!Array.isArray(steps)) return { text: "script must be a list", exit: 9 };
  const cursor = process.env.MIGENT_FAKE_CURSOR;
  mkdirSync(path.dirname(cursor), { recursive: true });
  const staged = steps.some((step) => step && typeof step === "object" && typeof step.stage === "string");
  if (!staged) {
    return withCursorLock(cursor, () => {
      const raw = existsSync(cursor) ? readFileSync(cursor, "ascii").trim() : "";
      const index = Number.parseInt(raw || "0", 10);
      const step = steps[index];
      writeFileSync(cursor, String(index + 1), "ascii");
      return step && typeof step === "object" ? step : { text: "script exhausted", exit: 9 };
    });
  }
  return withCursorLock(cursor, () => {
    const raw = existsSync(cursor) ? readFileSync(cursor, "ascii").trim() : "";
    const used = new Set(raw.startsWith("s:") ? raw.slice(2).split(",").filter(Boolean) : []);
    const named = promptStage(prompt);
    const candidates = named
      ? [{ stage: named, id: "" }]
      : continuationMatches(prompt).filter((match) => !existsSync(`${cursor}.claim.${match.id}`));
    for (const candidate of candidates) {
      const chosenIndex = steps.findIndex(
        (step, index) => !used.has(String(index)) && step && step.stage === candidate.stage,
      );
      if (chosenIndex < 0) continue;
      if (!named) writeFileSync(`${cursor}.claim.${candidate.id}`, candidate.stage);
      used.add(String(chosenIndex));
      writeFileSync(cursor, `s:${[...used].join(",")}`, "ascii");
      const step = steps[chosenIndex];
      return step && typeof step === "object" ? step : { text: "script exhausted", exit: 9 };
    }
    const openIndex = steps.findIndex(
      (step, index) => !used.has(String(index)) && step && typeof step === "object" && step.stage == null,
    );
    if (openIndex < 0) return { text: "script exhausted", exit: 9 };
    used.add(String(openIndex));
    writeFileSync(cursor, `s:${[...used].join(",")}`, "ascii");
    const step = steps[openIndex];
    return step && typeof step === "object" ? step : { text: "script exhausted", exit: 9 };
  });
}

function markSeen(stage) {
  const cursor = process.env.MIGENT_FAKE_CURSOR;
  if (!cursor || !stage) return;
  writeFileSync(`${cursor}.seen.${stage}`, "1");
}

function waitForStage(stage) {
  const cursor = process.env.MIGENT_FAKE_CURSOR;
  const seen = `${cursor}.seen.${stage}`;
  const deadline = Date.now() + 20_000;
  while (!existsSync(seen)) {
    if (Date.now() > deadline) {
      process.stderr.write(`timed out waiting for ${stage}\n`);
      process.exit(9);
    }
    sleepMs(20);
  }
}

function recordInvocation(extra) {
  const log = process.env.MIGENT_FAKE_LOG;
  if (!log) return;
  mkdirSync(path.dirname(log), { recursive: true });
  appendFileSync(log, `${JSON.stringify({ provider, argv: [provider, ...args], ...extra })}\n`, "utf8");
}

// Protocol 3: the stage result is the handoff file the prompt names. Mirrors a status-header reply.
function writeHandoff(prompt, text, step) {
  const target = [...prompt.matchAll(/^- Handoff file: `(.+)`$/gm)].at(-1)?.[1];
  if (!target) return;
  const headers = new Map();
  for (const line of String(text).split(/\r\n|\n|\r/)) {
    const at = line.indexOf(":");
    if (line.trim() === "" || at <= 0) break;
    headers.set(line.slice(0, at).trim().toLowerCase(), line.slice(at + 1).trim());
  }
  const status = headers.get("status");
  if (status !== "complete" && status !== "blocked") return;
  const document = { schema_version: 1, status };
  if (status === "blocked") document.blocker = headers.get("blocker") ?? "";
  else if (headers.get("decision")) document.decision = headers.get("decision");
  // Optional step key `next`: the `next` plugin recommendation a complete handoff carries.
  if (status === "complete" && step?.next !== undefined) document.next = step.next;
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, JSON.stringify(document), "utf8");
}

function responseText(prompt, step) {
  if ("text" in step) return String(step.text);
  if (process.env.MIGENT_FAKE_OUTCOME === "invalid") return "not a status header";
  if (prompt.includes("decision: approved|revise") || prompt.includes("`decision` is one of approved|revise.")) return "status: complete\ndecision: approved\n\nok";
  return "status: complete\n\nready";
}

// Optional step key `write_files`: { "<repo-relative path>": "<content>" }, written under --cwd before the response.
function writeFiles(step) {
  if (!step.write_files || typeof step.write_files !== "object") return;
  const root = argAfter("--cwd") || process.cwd();
  for (const [relative, content] of Object.entries(step.write_files)) {
    const target = path.join(root, relative);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, String(content), "utf8");
  }
}

function writeArtifact(prompt, step) {
  writeFiles(step);
  if (step.skip_artifact === true) return;
  // The latest Execution block wins: replayed history can hold earlier ones.
  const directory = [...prompt.matchAll(/^- Artifacts: `(.+)`$/gm)].at(-1)?.[1];
  const single = [...prompt.matchAll(/^Write the artifact as `(.+?)`/gm)].at(-1)?.[1];
  const listed = [];
  for (const lead of ["Write these artifacts in the artifacts directory:", "Write these only for the decision you choose; skip them for other decisions:"]) {
    const listAt = prompt.lastIndexOf(lead);
    if (listAt < 0) continue;
    const block = prompt.slice(listAt).split("\n").slice(1);
    const end = block.findIndex((line) => !line.startsWith("- `"));
    listed.push(...block.slice(0, end < 0 ? undefined : end).map((line) => line.match(/^- `(.+?)`/)?.[1]).filter(Boolean));
  }
  const names = single ? [single] : listed;
  if (!directory || names.length === 0) return;
  mkdirSync(directory, { recursive: true });
  for (const name of names) writeFileSync(path.join(directory, name), typeof step.artifact === "string" ? step.artifact : "# ready\n", "utf8");
}

function argAfter(flag) {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function emit(event) {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}

function codex(prompt, step) {
  writeArtifact(prompt, step);
  const exitCode = Number(step.exit || 0);
  if (exitCode) process.exit(exitCode);
  const text = responseText(prompt, step);
  writeHandoff(prompt, text, step);
  const fileText = "file_text" in step ? step.file_text : text;
  const stdoutText = "stdout_text" in step ? step.stdout_text : text;
  const lastMessage = argAfter("--output-last-message");
  if (lastMessage !== undefined) writeFileSync(lastMessage, String(fileText), "utf8");
  emit({ type: "thread.started", thread_id: "fake-codex-thread" });
  emit({ type: "item.completed", item: { type: "agent_message", text: stdoutText } });
}

function grok(prompt, step) {
  writeArtifact(prompt, step);
  const exitCode = Number(step.exit || 0);
  if (exitCode) process.exit(exitCode);
  const text = responseText(prompt, step);
  writeHandoff(prompt, text, step);
  const events = step.events || "text";
  if (events === "error") {
    emit({ type: "error", message: step.message || "provider failed" });
  } else if (events === "tool") {
    emit({ type: "text", data: "I'll update the file.\n" });
    emit({ type: "tool_call", toolCallId: "call-1", toolName: "write", rawInput: { path: "note.md" } });
    emit({ type: "text", data: text });
  } else {
    emit({ type: "text", data: text });
  }
  emit({ type: "end", sessionId: "fake-grok-session" });
}

const startedAt = Date.now();
const prompt = provider === "codex"
  ? readFileSync(0, "utf8")
  : (() => {
      const promptFile = argAfter("--prompt-file");
      return promptFile === undefined ? "" : readFileSync(promptFile, "utf8");
    })();
// Capability probes (`--help`, and `models` for grok) are not turns either: they must not claim a scripted step,
// or they take a step meant for a later turn and leave that turn without its script.
const isProbe = args.includes("--help") || args[0] === "models";
const step = isProbe ? {} : takeStep(prompt);
// Optional step key `record_prompt`: a file name, relative to --cwd, that receives this process's pid and the prompt it
// was given. It is written before the step's delay, so a test can tell the process holds that prompt.
if (typeof step.record_prompt === "string") {
  const root = argAfter("--cwd") || process.cwd();
  writeFileSync(path.join(root, step.record_prompt), JSON.stringify({ pid: process.pid, prompt }), "utf8");
}
const stage = promptStage(prompt) || (typeof step.stage === "string" ? step.stage : "");
markSeen(stage);
if (typeof step.wait_stage === "string" && step.wait_stage) waitForStage(step.wait_stage);
if (typeof step.delay_ms === "number" && step.delay_ms > 0) sleepMs(step.delay_ms);
recordInvocation({ started_at: startedAt, ended_at: Date.now(), stage });
if (provider === "codex") codex(prompt, step);
else if (provider === "grok") grok(prompt, step);
else {
  process.stderr.write(`unknown fake provider: ${provider}\n`);
  process.exit(2);
}
