# Architecture and core boundary

Package layout, the mechanisms that only the core owns, and the internal seams that
extend them. Behavior of each mechanism is owned by the linked documents.

## Package dependency direction

Dependencies point down. A package imports only packages below it.

| Layer | Packages |
| --- | --- |
| Entry point | `cli` |
| Execution | `engine`, `doctor`, `registry` |
| State | `session` |
| Foundation | `kernel` |
| Parsing | `workflow` |
| Leaf | `contracts`, `prompts`, `adapters` |

`contracts` and `prompts` import no other Migent package. `adapters` imports only `contracts`.
`cli` is the only package that imports `adapters`.
The client contract types (`CliClient` and its companions) live in `contracts`; `kernel` re-exports them.
Each package README states its own rules.

## Core-only mechanisms

These mechanisms stay inside the core. Nothing outside the owning package reads or writes their
state directly.

| Mechanism | Owner | Symbols | Behavior |
| --- | --- | --- | --- |
| Session lock | `session` | `SessionLock` | [Sessions](sessions.md) |
| Event log | `session` | `sessionEventLog`, `subscribeSessionEvents` | [Sessions](sessions.md) |
| Status fold | `session` | `foldStatus` | [Sessions](sessions.md) |
| Freeze and resume | `session` | `writeWorkflowFreeze`, `loadFrozenWorkflow` | [Sessions](sessions.md) |
| Scheduler and graph | `engine`, `kernel` | `runExecuteLoop`, `schedulableStageIds` | [Workflows](workflows.md) |
| Exit-code catalog | `contracts` | `EXIT_CATALOG` | [CLI](cli.md) |
| Session-status catalog | `contracts` | `SESSION_STATUS_CATALOG` | [Sessions](sessions.md) |

## Seams

Internal seams attach to the core mechanisms. Five first-party plugins consume them. `metrics` runs by default on
`session.completed`, from an automatic completion and from `session complete`, which runs
`completeSessionManually` (`engine` `src/complete-manually.ts`) inside a plugin scope. `prompt_cache_ttl` runs by
default as a `before` interceptor of `conversation.resume`. `next` adds a response contract to stages of
workflows with `downstream` and records the recommendations on `execution.finished`. `summarizer` is advisory and
opt-in: it writes `plugins/summarizer/summary.md` from the session snapshot and the bounded `artifacts` read.
`autotitle` is advisory and opt-in: on `session.started` it makes one agent call and proposes a `title`, which the
core applies only to a new (not prepared) session with no `title.json` yet. No third-party plugin extends Migent.
`invokeOnce` has one caller, the plugin host's `agents.invoke` call member (`src/plugin-host/agent-call.ts`). The
plugin host in `engine` `src/plugin-host/` is the one subscriber, and the `plugins` section is the one registered
config section.

| Seam | Location | Rule |
| --- | --- | --- |
| Event log and subscribers | `session` `src/event-log.ts` | Only writer of session events. Subscribers run synchronously inside the lock window. Folding events are delivered after `status.json` is written; heartbeats and item traces are delivered right after their append. |
| Event-kind traits | `contracts` `src/event-kinds.ts` | One read-only registry (`stream`, `folds`, `skipsStatusWrite`, `stderr`) derived from the event catalog. Other packages read traits here. |
| Config sections | `contracts` `src/config-sections.ts` | Static list of namespaced sections; `plugins` is the only one. Kernel merges and validates them, doctor reports them, session freezes them. There is no runtime registration API. |
| Plugin extensions | `contracts` `src/extension-catalog.ts` | Static, core-owned `PLUGIN_EXTENSIONS` catalog (today `prompt_cache_ttl` claims the agent key `policy` and the stage key `on_expired`): each entry claims flat keys on the workflow, stage, agent, or role level. `extensionCatalogIssues` rejects a duplicate plugin, a bad key, a key claimed twice on one level, and a core or legacy key, and the module asserts the catalog when it loads. Contracts and the workflow parser derive their valid keys from the same core property sets plus the catalog. A plugin manifest's `extensions` must equal its catalog entry (`createPluginRegistry`). There is no runtime registration API. |
| Plugin host | `engine` `src/plugin-host/dispatch.ts` | `PluginHost` subscribes to the event log for one run and queues `session.started`, `execution.finished`, `session.stopped` and `session.completed`. `withPluginScope` starts the host, runs an action that holds the session lock, then drains and closes before the caller releases it. Each artifact is written atomically, then recorded; a crash between them leaves an unrecorded file that `session show` reports. A handler must keep no per-invocation state at module scope, because invocations of several stages can run concurrently. The host activates each plugin once per run through a settle-once invoker, closes each invocation's context when it settles, and checks registrations against the manifest's `uses`. A handler's `call.session` reads (snapshot, `resumeFacts`) are captured by the core as evidence, never supplied by the plugin; before applying a result the host repeats the reads, and a changed read discards the result and re-runs once per operation cycle or trigger, then records `plugin.failed: stale`. A handler gets detached frozen data and a per-invocation `call` context, and returns proposals. The host validates them against the closed union (at most one artifact per invocation; at most one `title`, only from `session.started` and only with `uses.title`) and applies them under the session lock. A `title` is written by the core through `SessionStore.applyGeneratedTitle` under the `title.json` lock, and is recorded `rejected` (`explicit_title`, `user_title` or `already_generated`) when the session already has a title; a failed write is recorded as `plugin.failed`. It records `plugin.hook_invoked`, then `plugin.decision` or `plugin.failed`, enforces the invocation deadline, and settles every invocation before the lock is released. |
| Lifecycle host | `engine` `src/plugin-host/lifecycle.ts`, `src/execution/` | Plugin API 1.5. Runs a plugin's lifecycle handlers for role stages and offers `call.commands.run`. See [Plugin lifecycle points](#plugin-lifecycle-points). |
| Plugin validation | `contracts` `src/plugins.ts`, `kernel` `src/plugin-validation.ts` | Plugin API 1.1 adds an optional pure `Plugin.validate(input)`, which returns problems with a path and a message and does no I/O. Kernel `pluginValidationProblems` runs the `validate` member of every enabled plugin in an injected registry against the config and the workflow's inline agents and stage keys. `migent doctor`, session creation and role creation call it, so an invalid selector stops the run with exit 2 before anything is created. |
| Response extensions | `engine` `src/response-extensions.ts`, `kernel` `src/handoff.ts`, `prompts` | The engine builds the prompt entries and validation rules from the stage's frozen `response_contracts` and only for response protocol 4 or later, never from the live catalog or plugin. `loadHandoffFile` removes the active keys, checks the rest against the closed core schema, then checks each payload with the frozen schema (`invalid_extension`). The payload travels as `extensions` on `StageOutcome` (not in `toJson`) and `OutcomeData`, and `ExecutionApplier` writes it as `response_extensions` in the same `saveExecution` commit as the outcome. |
| Agent invocation | `engine` `src/agent-invocation.ts` | `targetFromAgent`, `bindTarget`, and `invokeOnce` run one provider turn with no stage. The stage runner binds targets through `bindTarget`. |
| Operation runtime | `engine` `src/runtime/` | Generic cycle: validate the request, evaluate the policy once, run the handler, validate its output, let the definition decide, authorize the transition against declared edges, apply the changes, continue. An optional `InterceptorChain` runs before the handler and after its output check, for the fields an operation declares `interceptable`; the runtime judges each proposal (declared fields only, re-validated, never a core change) and keeps the value unchanged for a refused one. An empty chain makes no extra await. It names no operation or plugin and imports nothing from `src/execution/` or `src/plugin-host/`. Exceptions, including cancellation, propagate. |
| Execution layer | `engine` `src/execution/` | Five operations (`agent.turn`, `reply.gate`, `run.verify`, and for plugin lifecycle points `lifecycle.run` and `commands.run`), the role and verify-only definitions, and `ExecutionApplier`. `agent.turn` runs the provider and the gates over its fresh reply; `reply.gate` gates a saved reply a resumed execution starts from. Handlers and definitions propose changes; the applier alone writes the conversation, status, progress, turn files, diagnostics, report publication, and verdict events, in list order and synchronously. A handler's own effects are controlled and limited to process metadata, stream events and heartbeats. Pure helpers stay in `src/turn-steps.ts`. |
| Resume gate | `engine` `src/execution/resume-operation.ts`, `gate-changes.ts`, `src/resume-gate.ts` | The core operation `conversation.resume` decides whether a conversation continues (`resume`), starts fresh (`fresh`) or stops for a human (`ask`), on stage dispatch, reopening of a cancelled execution, and role continuation. A one-use human decision and an existing pending stop are applied first, and a cancellation request is checked after the operation. The operation is interceptable: a plugin may supply its output, which the core validates (an expiry report is required for any verdict but `resume`, and its origin is never `human`). `GateApplier` alone writes `resume.expired`, synchronously, after it checks cancellation and the session lock. |
| Cancellation and crash limit | `engine` `src/execution/cancel.ts` | The session lock and the global cancellation request belong to the session layer (see [Sessions](sessions.md) for the persisted lifecycle). Cancellation is observed only inside the provider, the verify runner, and a lifecycle handler (including its `commands.run`), which are the handlers' own awaits. The handler commits the cancelled writes through the applier and rethrows; the runtime never catches it. A commit is one synchronous unit, so a cooperative interruption cannot split it. A process death in the middle of a commit is not covered: the writes already made stay, and recovery of that case is deferred, exactly as before the runtime. |

## Plugin lifecycle points

Plugin API 1.5 lets a plugin take part in a role stage. The catalog entry declares what a plugin may use, and the core
decides and records every effect.

| Point | Runs |
| --- | --- |
| `execution.starting` | Before the first turn, until its chain has committed. An execution reopened after an interrupted chain runs it again, and one past it does not |
| `outcome.proposed` | After a `complete` handoff passes every core gate, before the outcome commits. This covers a fresh turn and a saved reply that a resumed execution gates |
| `stage.unattended` | The whole body of an unattended stage: a stage that has no conversation and no client |

- A plugin registers at most one handler per point at activation: `call.lifecycle.on`, with the point in
  `uses.lifecycle`.
- The core invokes a point for a stage only when the entry's trigger key for it is set on the stage. A null value
  counts as unset.
- A handler receives detached, frozen data and returns one directive:
  - `proceed` commits the outcome, or lets the first turn run. Only `proceed` may carry `publish`: declared file names
    that the turn already has or the directive writes, copied to `artifacts/` after the execution save.
  - `continue` (with `prompt` and `turn_kind`) sends the prompt into the same conversation as the next turn.
    The turn kind must be one the entry declares, and the point runs again after the next `complete`.
  - `fail` (with a declared `reason` or `null`, and a `message`) fails the execution. A null reason is a generic stage
    failure, so `session continue` retries the stage.
- Any directive may also carry the following. Events, files, and the progress field must be declared by the entry:
  - `state`: opaque data under `plugin_state.<plugin>` in `execution.json`. It is returned on the next invocation of the
    same execution, also after a reply or a restart, and a new execution starts with none.
  - `progress`: written verbatim as the declared top-level `execution.json` field.
  - `events` and `turn_files`: declared event kinds, and declared file names written to `turns/NN/`. Each event is
    validated and recorded with one timestamp.
  - `carry`: labeled paths, saved as `carry` in `execution.json`. The next execution of the stage lists each in its
    Execution block as `- <label>: <absolute path>`.
  - `resume_prompt`: stored with a `fail` directive.
- Each accepted directive is its own applier commit, made before the next handler of the chain runs: `turn_files`, then
  `events` in list order, then `progress`, `state`, and `carry` with the execution save, then `publish`. A `proceed`
  commits in the same way, so a later handler sees its files and a later terminal directive keeps them. A `continue`
  persists its `turn_kind` with `pending_turn` in the same commit as every queued turn, so a cut-off turn resumes
  under that kind.
- `call.commands.run` needs `uses.commands` and works only inside a lifecycle invocation. It runs as the distinct
  operation `commands.run` through the operation runtime, with no interceptable field, over the existing command
  runner. It clears a stale process endpoint, records the declared
  `started_event` before launching so a cancellation leaves it, emits the declared `heartbeat_event`, and returns the
  raw result of each command. The core checks each heartbeat record against its declared schema as it emits it, and a
  mismatch stops the command and fails the invocation. One command runs at a time per invocation, and a second call
  is refused. Each run writes its logs under `turns/NN/lifecycle/<run>/commands/`, so it never overwrites another
  run's logs or the core verify report's.

### Host rules

The host fails closed and the failure is recoverable:

- A missing registration (an inactive plugin, a failed activation, or no handler for the point), a throw, an invalid or
  undeclared directive field, and a missed deadline fail the execution with a null `failure_reason` and the message
  `plugin <id> cannot run <point> for stage <stage>`.
- A missing registration records no `plugin.failed`. The other cases record one `plugin.failed` with `on_error:
  ignore`, whatever is configured, so they never create a hold.
- There is no retry. The deadline does not count time inside `commands.run`.
- A handler that returns or throws with a command still running does not settle until the command has stopped, and a
  returned directive is then not committed.
- A cancellation waits for a running command to stop its process and clear its endpoint, then commits the cancelled
  writes once and propagates. It is not a `plugin.failed`.
- A directive is checked at the host boundary: only the keys of its variant, declared turn kinds, reasons, events, and
  files (never inherited names), plain data that can be saved, and a `publish` name that the same directive writes or
  the turn already has. Any violation is a generic failure with one ignored `plugin.failed`.
- A stage with a core `verify` list and a trigger keeps the verify run. `outcome.proposed` runs after a passing
  verify and before the stage completes.
- Handlers of one point run in chain order, and the first directive other than `proceed` ends the chain.

### Unattended stages

A catalog entry may declare `unattended {trigger, execution_kind}`. A stage with no `verify` list and that trigger key
set is unattended: the core runs the entry's `stage.unattended` chain and records `kind: <execution_kind>` in
`execution.json`. It has no role, no conversation, and no client. A `fail` directive ends it, and on resume the core
reruns the declared kind with a new execution and never reopens a client. The freeze records the entry's `unattended`
pair under `extensions.<plugin>`, so a stage keeps parsing from its freeze alone. A malformed record makes the freeze
corrupt. The host rules above apply to `stage.unattended` unchanged.

### Failure classes, files, and prompt contributions

- A catalog entry's `reasons` map names each failure reason as `held_conversation` (exit 6) or `held_rerun` (exit 7).
  Scheduling, `markFailedResumes`, stop reasons, and exit mapping read the classes, and a rerun hold outranks a
  conversation hold. A held conversation resumes with the stored `resume_prompt` alone, or after the full stage
  prompt. The exit rows are described generically in the exit-code reference.
- `files.report` names the report file and the progress pointer. The failure report and the CLI label (`cli_label`)
  read them, and `files.upstream_label` names that file in dependency and route-back lines of later stage prompts.
- A plugin's optional `stagePrompt(input)` is evaluated once at freeze time and frozen under
  `targets.<stage>.extensions.$stage_prompts.<plugin>`. Its title and body render in the stage-start prompt after the
  Verify section. A resume never evaluates it again.

## Boundary rules

- Plugins never receive internal objects such as `SessionLock`, store handles, or execution state.
  A seam passes detached, frozen data; operation inputs and outputs are plain data.
- Session events are recorded only through the event log, and `status.json` is derived from them by the fold.
  Both run under the session lock. Other session files are written by their owning `session` functions.
- Every plugin read removes plugin-owned extension keys. The only path to extension data is `config.extensions`,
  which returns the calling plugin's own frozen keys. `call.session.snapshot().workflow` drops `extensions` and the
  owned agent keys of inline stage agents, and `config.core('agents' | 'roles')` drops the catalog's agent and role
  keys, both through `withoutOwnedKeys`. A field no plugin owns is returned unchanged. A new plugin read that returns
  workflow or config data must do the same.
- Resume reads the frozen core workflow, `roles`, and `targets`, not live files. A registered
  config section follows its own freeze policy (`frozen`, `live`, or `per_entry`).

## Freeze keys

The freeze file keeps resolved core settings at the top level: `roles` and `targets`.
The key `config` holds only registered config sections. Plugin extensions add three optional keys:
`extensions` (the version and owned keys per level of every plugin with a catalog entry),
`targets.<stage>.extensions`, and `role_extensions`. They are written only when non-empty. Reading a freeze never
consults the current catalog: ownership comes from the recorded `extensions` map. See [Sessions](sessions.md).

## Related documents

- [Documentation map](README.md)
- [Sessions](sessions.md)
- [Workflows](workflows.md)
