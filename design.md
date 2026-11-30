# Refactor: stage verification is owned by a first-party plugin on generic core primitives

## Outcome and scope

Move verification config, validation, policy, events, failure reasons, prompts, and reports for both forms
(post-handoff verification on role stages, and verify-only stages) out of the core into a first-party `verification`
plugin. The core gains no notion of "verify" or "check". It exposes generic stage-lifecycle primitives that this plugin
uses first and that a later plugin can reuse, for example to run commands at the start of a stage. The core keeps
scheduling, state transitions, persistence, process ownership, cancellation, the session lock, the event log, the
fold, the freeze, and the exit-code catalog. Source: issue #175 (triage `.migent/sessions/61/handoff/1/issue.md`),
parent #145, extension mechanism #174.

Constraints: plugins propose and the core decides and records (#145). Plugins receive detached data only
(`docs/architecture.md`). Verification is never silently dropped.

Non-goals: reusing agent-run evidence, avoiding repeated runs, changing defaults (`max_verify: 3`, no timeout), retry
policy, trust rules, shell selection, report or prompt text, and a pre-stage command plugin (the primitive is added,
the plugin is not).

- AC1: A workflow file that loads today loads unchanged, with the same `verify`, `max_verify`, and `verify_timeout` keys
  and defaults. It produces byte-identical results in all of these:
  - stage outcomes and `failure_reason` values;
  - `verify.*` event names, payloads, log placement, fold timing, and stderr lines;
  - `execution.json` `verify` and `turns` fields;
  - `turns/NN/verify.md` and `artifacts/verify.md`;
  - every prompt: the stage-start `### Verify` section, dependency and routed `verify report` lines,
    `Previous verify report`, the repair prompt, the repair closing line, and the fresh-conversation resume prompt;
  - stop reasons and exit codes (6 `verify_exhausted`, 7 `verify_failed`);
  - the CLI `verify:` line and session failure reports.
- AC2: A failed verification still blocks dependents and completion. `session continue` on an exhausted role stage
  resumes the same conversation with the last report and a fresh budget, keeping today's client and model refusal
  rule. `session continue` on a failed verify-only stage reruns it in a new execution without a client.
- AC3: Timeouts, cancellation, process cleanup, heartbeats, per-command logs, and infra errors behave as today, outcome
  by outcome (see the outcome table). A cancelled run still leaves its `verify.started` event.
- AC4: The core contains no verify-specific key, default, rule, policy, event kind, trait, prompt text, artifact name,
  or failure-reason branch outside the `verification` catalog entry. That entry lives in `contracts` with its schemas
  and pure `rules` (D15), and generic core code reaches it only through catalog declarations. The other exception is
  the names of exit catalog rows 6 and 7, which are kept for output compatibility (D9).
- AC5: Every verify diagnostic keeps its message, path, and code on workflow load (doctor, session creation, and
  refresh) and on draft validate, render, and save. That includes draft diagnostics reported next to unrelated invalid
  fields, the `verify.md` filename collision rules, and `role is required` for an undeclared role-less stage.
- AC6: A workflow with a non-null `verify`, `max_verify`, or `verify_timeout` while `plugins.verification.enabled:
  false` is set is refused with exit 2 by `migent doctor`, session creation, and resume. Null values mean unset, as
  today.
- AC7: A session frozen before this change whose freeze declares verification still reads for `session show`,
  inspection, and `session complete`. It is refused with exit 2 by every resume path, including `--refresh-workflow`,
  and the refusal comes before the freeze is replaced.
- AC8: Regression tests cover both verification forms, the primitives, and the compatibility rules. Docs describe the
  plugin config and compatibility, and the architecture doc describes the primitives.
- Accepted change: metrics reports `verify: null` instead of a zero-run object for an execution whose stage declares
  verify but that recorded no `verify.*` event (human decision, attempt 4).

## Current state

The facts below come from branch `refactor/175-verification-plugin`, which was created from `origin/next` at 2992919.
It follows the CONTRIBUTING.md `<type>/<issue>-<slug>` rule.

- **Config and parsing.**
  - `verify`, `max_verify`, and `verify_timeout` are in `STAGE_CORE_PROPERTIES` (`packages/contracts/src/workflow.ts`),
    each nullable.
  - `packages/workflow/src/stage-fields.ts` gives field-specific messages: `must not be empty`, `Missing or invalid
    ... item`, `items must be one shell line`, `requires verify`, positive integer, and `cannot be combined with
    verify`. Null or absent means unset.
  - A role-less stage is valid only with a non-empty readable `verify` in schema v2 or later. Otherwise it gets
    `stages.<id>.role is required.` (`parse.ts`, `draft/stage.ts` `readStageKind`).
  - The draft path reads `max_verify` and `verify_timeout` even when `verify` is unreadable (`readVerifyLimits`).
  - Generic extension keys are checked by `packages/workflow/src/extensions.ts` with `Missing or invalid <path>.` and
    code `missing-or-invalid`. Parser messages get `invalid-verify` from `workflowRuleCode`.
- **Filename reservation.** An artifact `file` may never be `verify.md` (`artifacts.ts` `readArtifactFile`). Under
  legacy `produces`, a role stage with `verify` may not produce `verify.md` (`draft/stage.ts`).
- **Graph rules.**
  - In the strict parser, `validateVerifyPaths` (`artifacts.ts`) builds completion points: `completion.stage` before
    v2; for every version, routes to `complete`; from v2, leaf stages. The conditional-set rule is in `graph.ts`.
  - The draft collector (`draft/graph.ts`) reports both rules over partially valid drafts, using tri-state fields.
  - `packages/doctor/src/authoring.ts` `validateWorkflowDraft` uses the collector and not `pluginValidationProblems`.
- **Freeze.** `packages/session/src/session-freeze.ts` `verifyFields` writes the keys as core stage keys. An
  unrecorded non-core body key makes the freeze corrupt.
- **Execution.**
  - `run.verify` (`packages/engine/src/execution/handlers.ts`) clears the process endpoint on role stages and emits
    `verify.started` before running. It runs `VerifyRunner` (`packages/kernel/src/verify-runner.ts`) and emits
    `verify.heartbeat`. It then proposes `saveTurnVerify` for every result, including infra errors, before the verdict.
  - `role-definition.ts` `afterVerify` counts the run and handles three cases:
    - Infra error: a stage failure with the counted `verify` progress, no `failure_reason`, and no `verify.failed`.
    - Green: `verify.passed`, then publication.
    - Red: `verify.failed` on every red run, including the exhausting one, then either repair or `verify_exhausted`.
  - `verify-only-definition.ts` handles green and red, where red and infra errors both emit `verify.failed` and fail
    with `verify_failed`.
- **Event traits.** In `packages/contracts/src/event-kinds.ts`, the four `verify.*` kinds fold, `verify.heartbeat`
  skips the status write, `verify.failed` goes to stderr, and none of them is a stream kind.
- **Prompts.**
  - The stage-start template renders `### Verify` with the commands (`prompts/stage-start.md.hbs`).
  - `continuation.md.hbs` renders dependency and routed `verify report` lines. Kernel `prompt.ts` `dependencyLines` and
    routed lines add them when the stage declares verify.
  - `execution.md.hbs` renders `Previous verify report`, using `run-drive.ts` `previousReportPath`.
  - The repair prompt (`verify-repair.md.hbs`, kernel `buildVerifyRepairPrompt`) takes the report, red, max, artifact,
    task, and session paths.
  - The `repair` turn kind has verify-specific closing lines (`packages/prompts/src/index.ts`).
  - A fresh-conversation resume appends the repair prompt to the full stage prompt (`resume-dispatch.ts`).
- **Resume, scheduling, and reporting.**
  - Kernel `selection-history.ts`, `selection.ts`, and `selection-stops.ts` branch on `verify_failed` and
    `verify_exhausted`.
  - `session-store-resume.ts` skips these reasons in `markFailedResumes` and treats `kind: verify` executions as having
    no conversation.
  - `session-failure-report.ts` resolves `verify.last_report`, or `turns/01/verify.md` by reason.
  - CLI `execute.ts` prints the `verify:` line for exit 7.
- **Plugin API 1.4** has hooks, interceptors, `validate`, and `responseContract`. Only enabled plugins validate. The
  catalog claims keys only.
- **Consumers.** `metrics` reads `verify.*` events and the stage `verify` key.

## Solution

### Ownership after the change

| Concern | Owner |
| --- | --- |
| Stage keys, defaults, field and graph rules, and their messages | `verification` catalog entry in `contracts` (schemas and pure `rules`, D15) |
| Running the list, classification, counters, report, prompt and closing text | `verification` plugin (lifecycle handlers and pure renderers) |
| Event kinds and traits, failure reasons, the artifact and turn file name, progress field, execution kind, prompt labels | `verification` plugin, declared in its catalog entry |
| Processes, timeouts, cancellation, logs, lock, event log, fold, freeze, writes, scheduling, resume, exit codes, filename reservation, prompt assembly | Core, generic over catalog declarations |

### Generic core primitives (plugin API 1.5)

Each primitive is a static declaration in the plugin's `PLUGIN_EXTENSIONS` entry, checked by `extensionCatalogIssues`,
or a plugin member. None names a plugin. Throughout, **a claimed key whose value is null counts as unset**.

1. **Trigger keys and lifecycle points.** A plugin registers at most one handler per point at activation
   (`uses.lifecycle`).
   - `execution.starting`: before the first turn of a role execution. No first-party user yet.
   - `outcome.proposed`: after a `complete` handoff passes every core gate, before the outcome commits. This covers a
     fresh turn and a saved reply that a resumed execution gates.
   - `stage.unattended`: the whole execution of a role-less stage.

   A catalog entry names one trigger key per point it uses. The core invokes the point for a stage only when that key is
   set on the stage, so stages without it never reach the plugin.
2. **Unattended stage kind.** A catalog entry may declare `unattended: { trigger, execution_kind }`. A role-less stage
   in schema v2 or later is unattended when exactly one entry's unattended trigger is set and valid under the entry's
   field schema. Otherwise it gets today's `stages.<id>.role is required.`, on the strict and draft paths alike. Its
   executions record `kind: <execution_kind>`. The core treats every non-agent kind uniformly: no conversation, no
   client, and a rerun on resume.
3. **Directives.** A handler returns one of these:
   - `proceed`: commit the outcome, or complete the unattended execution.
   - `continue { prompt, turn_kind }`: role stages only. The prompt goes into the same conversation as the next turn,
     and the point runs again after the next `complete`. `turn_kind` must be one the catalog entry declares
     (`repair`). The core persists it as `turn_kind` with `pending_turn` in the same commit as today's `queueTurn`, so
     `execution.json` keeps `turn_kind: repair` and a cut-off turn resumes through the existing stored-turn path.
   - `fail { reason | null, message }`: fail the execution. A `reason` must be declared (primitive 6). `null` is a
     generic stage failure, handled exactly like today's role-stage infra error.

   Every directive may also carry these, all optional:
   - `state`: opaque data, persisted in `execution.json` under `plugin_state.<plugin>`, and returned on the next
     invocation in the same execution, including after a reply or a restart. A new execution starts with none.
   - `progress`: data written verbatim as the declared top-level `execution.json` field.
   - `events`: declared kinds, validated against declared schemas.
   - `turn_files`: declared names, written to `turns/NN/<name>`.
   - `publish`: declared artifact names to copy from the current turn to `artifacts/` on `proceed`.
   - `carry`: `[{ label, path }]`, persisted, and rendered by the core in the next execution of the same stage as
     ``- <label>: `<abs path>` `` in the Execution block.
   - `resume_prompt`: on `fail` with a `held_conversation` reason, the text the core sends when that stage resumes.

   **Commit order** is one applier commit per directive, as today: `turn_files`, then `events` in list order, then
   `progress` and `state` with the execution save (status, outcome, `failure_reason`), then `publish`. This is the order
   `saveTurnVerify` → verdict events → `saveExecution` → `publishVerifyReport` used today.
4. **Command capability.** `call.commands.run({ commands, timeout_sec, started_event, heartbeat_event })` is available
   only inside a lifecycle invocation (`uses.commands`). The core does the following:
   1. Clears a stale process endpoint on role stages, as today.
   2. Records `started_event` (a declared kind and payload) through the event log before launching, so a cancellation
      leaves it.
   3. Runs the list through the existing runner (shell, logs, tails, timeout, process metadata, cancellation), emitting
      `heartbeat_event` with `{ turn, command, elapsed_seconds }`.
   4. Returns raw per-command results (status, exit code, log path, tail) and `infra_error`.

   It is the generic operation `commands.run`, with no interceptable fields, like `run.verify` today.
5. **Declared event kinds with traits.** A catalog entry declares each event kind with its schema and traits (`folds`,
   `skipsStatusWrite`, `stderr`, `stream`), in the vocabulary of `EventKindTraits`. `EVENT_KIND_TRAITS` and the event
   schema registry are the union of the core catalog and the declared kinds, so log placement, fold timing, and stderr
   reporting are as today. Plugin snapshots show them, as today.
6. **Declared failure reasons with generic classes.** Each declared reason maps to a class:
   - `held_conversation` (exit 6): `session continue` resumes in a new execution with the stored `resume_prompt`.
     The prompt is sent alone when the resume gate keeps the conversation, and appended after the full stage prompt
     when it starts fresh, as `resume-dispatch.ts` does today. The client and model refusal rule applies.
   - `held_rerun` (exit 7): `session continue` reruns the stage in a new execution.

   Scheduling, `markFailedResumes`, stop reasons (`held_rerun` before `held_conversation`), and exit mapping read the
   class only. The stop reason value is the reason name.
7. **Declared files.** A catalog entry declares the following:
   - Turn and artifact file names (`verify.md`). Each declared name is reserved: on the strict and draft paths the
     core rejects an artifact `file` equal to it with today's message (`<label>.file cannot be <name>.`). Under legacy
     `produces`, it rejects the name on a stage where the declaring entry's trigger is set, with today's message.
     Reservation follows the catalog, whatever the enablement.
   - A **report file** and a **report pointer** for failure reporting. The pointer is a path inside the declared
     progress field (`verify.last_report`). `session-failure-report` keeps today's lookup:
     1. If the failed execution's progress records a non-empty pointer, it links that file when it exists and links
        nothing otherwise.
     2. Only when no pointer is recorded, and the `failure_reason` is one the entry declares, it links
        `turns/01/<report file>` when that file exists.

     This is the same rule for new and legacy executions, so a stale file is never linked. For exit class
     `held_rerun`, the CLI prints the declared label (`verify: executions/<id>/turns/01/verify.md`), as today.
   - An **upstream label** (`verify report`). For a completed dependency, or a router on a route-back, whose trigger key
     is set, the core lists `artifacts/<name>` with that label in the continuation lines. The condition is the same as
     today's `dep.verify.length > 0`. The template renders the label where it renders `verify report` today, and
     `artifact` for other lines.
8. **Frozen stage contributions.** A pure plugin member `stagePrompt(input)` is evaluated at freeze time, like
   `responseContract`. It returns `{ title, body }` or `null` per stage, frozen under `targets.<stage>.extensions`.
   The stage-start template renders each frozen contribution as `### <title>` and `<body>` in the place of today's
   `### Verify` section. It is never evaluated on resume.
9. **Declared turn kinds.** The catalog entry declares each turn kind its `continue` directives use, with its closing
   lines `{ plain, handoff }`. The entry for `repair` carries today's two repair lines. The core's stored-turn set
   (`run-facts.ts` `TURN_KINDS`) and the prompt closing-line table are the union of the core kinds and the declared
   kinds, so `turn_kind: repair` reads back on resume and the text is unchanged.
10. **Lifecycle invocation input.** Detached data: stage id, form (`role` or `unattended`), turn, the plugin's own
    frozen stage keys, `state`, the stage artifact path, and the task file and session directory paths. A renderer
    needs only these.
11. **Catalog rules (semantic validation).**
    - A catalog entry may carry a pure function `rules(view)` next to its field schemas, in `contracts`. It returns
      problems with a message, a path, and an optional declared code (`invalid-verify`).
    - `view` is a detached workflow view: `schema_version`, legacy `completion.stage`, and for each stage its id, index,
      `has_role`, `depends_on`, route targets (with `complete`), `run_when` presence, and the entry's raw keys. Each
      field is tri-state: `valid`, `invalid`, or `absent`, and the strict path supplies only `valid`.
    - The workflow parser (`parseWorkflowMapping`) and the draft collector call `rules` for every catalog entry,
      through the catalog they already receive, which defaults to `PLUGIN_EXTENSIONS`. Every load path therefore runs
      the rules without injection: load, migration (`cli` `migrate.ts`, kernel `migration.ts`, `workflow-text.ts`),
      draft validate, render, and save, doctor, session creation, refresh, and role creation. The freeze read-back
      follows primitive 14.
    - Enablement plays no part, as with schema checks today. A strict-path problem throws a `ConfigurationError` with
      today's message, and a draft problem is reported with today's path and code.
    - A catalog entry with `diagnostics: rules` replaces the generic `Missing or invalid` schema issues for its keys
      with its `rules` problems. That yields today's field-specific messages, including the draft case that checks
      `max_verify` and `verify_timeout` when `verify` is unreadable.
    - Pure graph helpers (dependency closure, completion points, definite conditional reach) move to `contracts` and
      are shared by `rules` and the core.
    - `Plugin.validate` stays for config and runtime checks that need plugin options. The `verification` plugin has
      none.
12. **Enforced extensions.** A catalog entry with `enforced: true` refuses a config or freeze that sets any of its keys
    to a non-null value while the plugin is disabled or unregistered: exit 2, code `extension-plugin-disabled`. The
    check runs in `pluginEntryIssues`, so doctor, creation, and resume reach it.
13. **Former core keys.** A catalog entry may carry one immutable `legacy` block that describes the freezes written
    before it took over its keys: `{ keys, unattended }`, where `unattended` is the historical `{ trigger,
    execution_kind }` or null. The block is historical data, not current policy:
    - It never follows later changes to the entry's `version`, fields, triggers, or `rules`.
    - A test pins it to a literal fixture.
    - `extensionCatalogIssues` rejects a key that appears in two entries' `legacy` blocks, and an entry `version` of 0.
    - The block must stay in the catalog for as long as Migent reads such freezes, like any read path for old sessions
      (`packages/session/README.md`).

    A freeze body with any `legacy.keys` key set to a non-null value and no `extensions.<plugin>` record reads as a
    recognized legacy form, not as corrupt.
    The resume gate refuses it with exit 2, code `extension-legacy-freeze`, and the message names the session and the
    way out. `refreshSessionWorkflow` runs the check before `refreezeWorkflow`.
14. **Freeze read-back of catalog declarations.** Today `readWorkflowFreeze` parses the body with `recordedCatalog`,
    which rebuilds only plugin ids, versions, and accept-any keys (`packages/session/src/freeze-extensions.ts`). Two
    additions keep read-back self-contained and version-safe:
    - **Recorded unattended metadata.** Writing a freeze copies the owner's `unattended: { trigger, execution_kind }`
      into its `extensions.<plugin>` record. The record is written only when the entry declares it, so freezes of other
      plugins are unchanged. `recordedCatalog` rebuilds it, so a new verify-only stage parses as unattended from the
      freeze alone and never gets `role is required`. A record without it declares no unattended kind. An unknown or
      malformed `unattended` field makes the freeze corrupt, like other malformed records.
    - **Version-compatible rules.** Read-back runs an entry's `rules` only when the current catalog has an entry for
      that plugin whose `version` equals the recorded version. The rules are then the ones the freeze was validated
      with. Otherwise read-back skips them, matching today's rule that a freeze whose values the current plugin schema
      would reject still reads. Such a session is refused on resume by the existing `extension-unregistered` or
      `extension-version-changed` gate, so skipped rules never let it run. A rule problem on a version-matched freeze
      makes it corrupt, as a parser error does today.
    - **Legacy read-back.** When a body sets a `legacy.keys` key and has no `extensions.<plugin>` record, the reader
      builds a synthetic record from that entry's `legacy` block only. The record has these parts:
      - the plugin id;
      - version `0`, which no catalog entry may use (`version` stays a positive integer), so it never matches a current
        rule set;
      - the block's keys with accept-any schemas;
      - the block's historical `unattended` declaration;
      - a `legacy: true` marker, which is never written back.

      Inspection then works as follows:
      - Because the version cannot match, no plugin `rules` run. The body was validated by the core parser of the
        Migent that wrote it, and the remaining core structure checks (graph, routes, artifacts) still apply, as for
        any freeze. Nothing in the current entry's version, fields, triggers, or rules can make a legacy freeze
        unreadable.
      - A role-less stage whose historical trigger (`verify`) is non-null reads as unattended with the historical
        `execution_kind` (`verify`). `session show`, inspection, and `session complete` work.
      - The resume gate sees `legacy: true` and refuses with `extension-legacy-freeze` (primitive 13) before any
        dispatch or refresh.
      - The `legacy` block is the only catalog data that read-back of a legacy body consults. It is fixed historical
        metadata, so read-back stays independent of current policy.

**Host rules for lifecycle invocations.** These are fail-closed and recoverable.
- **Activation** keeps today's contract. It runs once per run before dispatch and is not tied to a stage. A failure is
  recorded as `plugin.failed` (hook `activate`) with the configured `on_error`. The `verification` manifest default is
  `ignore`, like the other default plugins, so an activation failure sets no hold by default, and a workflow with no
  triggered stage runs unaffected. A user who sets `on_error: stop` or `fail` gets today's hold semantics.
- **Triggered points.** When a stage triggers a point and its owner has no live registration for it (inactive,
  activation failed, or no handler registered), the core does not invoke anything. It fails that execution with
  `failure_reason: null` and the message `plugin <id> cannot run <point> for stage <stage>`. No second `plugin.failed`
  is recorded for the missing handler.
- **Invocations.** A throw, an invalid or undeclared directive field, or a deadline fails the execution the same way.
  The host records `plugin.failed` with `on_error: ignore` written explicitly as applied, whatever the configured
  value. The hold fold (`session-fold-holds.ts`) counts only `stop` and `fail`, so these events never create a hold.
- **Scheduling** sees only the failed execution. It is a generic stage failure, which `session continue` resumes
  through `markFailedResumes` for both forms. A role stage retries; an unattended stage runs again in a new execution
  with no client. A new run activates the plugin again.
- These failure modes are new: today's core path cannot fail this way. Verification never passes and never disappears
  because of them.
- There is no retry and no stale re-run. The deadline excludes time inside `commands.run`. A cancellation inside
  `commands.run` commits the cancelled writes as today and propagates; it is not a `plugin.failed`.
- Handlers of one point run in chain order, and the first non-`proceed` directive ends the chain.

### The `verification` plugin (`packages/plugins/src/verification/`, new)

- **Manifest:** `id: verification`, `apiVersion 1.5`, `advisory: false`, `defaultEnabled: true`, `uses.lifecycle`,
  `uses.commands`. It uses no session reads and no agents.
- **Catalog entry, version 1:**
  - `fields.stage`: `verify`, `max_verify`, `verify_timeout`, with today's nullable schemas.
  - Triggers: `outcome.proposed: verify` and `unattended: { trigger: verify, execution_kind: verify }`.
  - `enforced: true`, `legacy: { keys: [verify, max_verify, verify_timeout], unattended: { trigger: verify,
    execution_kind: verify } }` (pinned), and `diagnostics: rules` with code
    `invalid-verify`.
  - Reasons: `verify_exhausted: held_conversation` and `verify_failed: held_rerun`.
  - Events with today's schemas and traits:
    - `verify.started`: folds.
    - `verify.heartbeat`: folds and skips the status write.
    - `verify.failed`: folds and goes to stderr.
    - `verify.passed`: folds.
  - Files: turn and artifact `verify.md` as the report file, report pointer `verify.last_report`, upstream label
    `verify report`, CLI label `verify`, and progress field `verify`.
- **`rules`** (catalog entry, in `contracts`, D15): today's field rules, both graph rules (strict and draft), and the
  `run_when` conflict, with today's messages and paths. The entry sets `diagnostics: rules`.
- **Manifest defaults:** `on_error: ignore`.
- **Turn kinds:** `repair`, with today's two closing lines.
- **`stagePrompt`:** `{ title: 'Verify', body: <today's sentence and command list> }` when `verify` is set.
- **Pure renderers:** the report formatter and the `verify-repair` text move into the plugin. The plugin imports only
  `contracts`, so its templates are plain functions, with output fixed by fixtures.

**Outcomes.** Each run calls `commands.run` with `started_event: verify.started { turn, commands }` and
`heartbeat_event: verify.heartbeat`. It always proposes `turn_files: verify.md` and `carry: [{ Previous verify report,
turns/NN/verify.md }]`. `runs` and `red` live in `state`, and role stages mirror them to `progress.verify` (`runs`,
`red`, `max_verify`, `last_result`, `last_report`) with `turns`.

| Form | Result | Events | Progress | Directive |
| --- | --- | --- | --- | --- |
| role | infra error | none | counted run, `last_result: fail` | `fail { null, infra message }` |
| role | green | `verify.passed { turn, report }` | counted | `proceed`, `publish: verify.md` |
| role | red, `red < max_verify` (default 3) | `verify.failed { turn, red, max_verify, command, status, exit_code, report }` | counted | `continue { repair prompt, turn_kind: repair }` |
| role | red, `red = max_verify` | `verify.failed` (same payload) | counted, with `failure_reason` | `fail { verify_exhausted }` with `resume_prompt` = repair prompt at `red = max_verify`, artifact path null |
| unattended | green | `verify.passed { turn, report }` | none | `proceed`, `publish: verify.md` |
| unattended | red | `verify.failed { turn, command, status, exit_code, report }` | none | `fail { verify_failed, "Verify failed: <command>" }` |
| unattended | infra error | `verify.failed` with null command, status, and exit code | none | `fail { verify_failed, infra message }` |

### Other consumers

- **Stage view.** `verify`, `max_verify`, and `verify_timeout` stay in the stage view. They are filled from the
  frozen or parsed extension values, with defaults from a pure plugin member `describeStage`, so the JSON is unchanged.
- **Metrics.** `metrics` derives verify stats from events only, which is the accepted change.
- **Removed from core:**
  - the kernel `VERIFY_*` constants, selection helpers, `buildVerifyRepairPrompt`, and the `verify` branches of
    `dependencyLines` and the routed lines;
  - `previousReportPath`; the `verify-repair` template; the verify section of `stage-start`; the `repair` turn kind
    text;
  - `verify-only-definition`, which becomes the generic unattended definition, and `run.verify`, which becomes
    `commands.run`;
  - the `verify.*` rows of the core event catalog and traits;
  - `VERIFY_ARTIFACT`, the `StageSpec` verify fields, and the verify stage-field parsers.

### Compatibility

- **Workflow files:** no change and no schema bump.
- **New freezes:** the keys are recorded under `extensions.verification`.
- **Legacy freezes:** they read for inspection and are refused on resume and refresh (primitives 13 and 14). A
  legacy freeze without set verify keys is unaffected.
- **Completed legacy sessions:** their files and events use the strings the plugin declares. The failure report rule
  reads the same `turns/NN/verify.md`.
- **Role sessions:** they have no stage `verify` and are unaffected.
- **`run.verify` interceptors:** the id is gone, there are no third-party plugins, and the intercept test is retargeted
  to `commands.run`.

### Transition order

The phases land in one PR (D5), sequenced by planning:
1. Contracts: catalog declarations, the validation input, directives, API 1.5, the shared graph helpers, and event
   traits as the union of the core catalog and declared kinds.
2. Core primitives, alongside the existing core verify path, with a test plugin.
3. Validation options threading on the strict and draft paths, and declared filename reservation.
4. The `verification` plugin and the ownership switch in one phase. All verify code leaves the core, and the legacy
   freeze refusal is added. No state runs both paths.
5. Docs and generated references.

## Decisions and trade-offs

- D1 (human): Keep the flat keys and move ownership to the catalog. No migration is needed.
- D2 (human, attempts 5 to 7): The core has no check or verify concept. It provides generic lifecycle points, an
  unattended kind, `commands.run`, opaque state, and declared events, reasons, and files. The plugin classifies all
  results.
- D3 (human): Refuse to resume legacy freezes that declare verification, and run the check before `--refresh-workflow`
  replaces the freeze.
- D4 (human): Disabling an enforced plugin whose keys are set is refused with exit 2. Null means unset.
- D5 (human): One issue, with a phased plan on this branch.
- D6 (human): The plugin owns the graph rules through a tri-state, graph-aware validation input on the strict and draft
  paths.
- D7 (human): Metrics derives verify stats from events only, and the `null` difference is accepted.
- D8 (human): Failure reasons are plugin-declared and mapped to the classes `held_conversation` (6) and `held_rerun`
  (7).
- D9 (human): Exit catalog rows 6 and 7 keep their names and codes; their descriptions use the generic classes.
- D10 (human): `verify.*` events are plugin-owned through the catalog, and the catalog carries their traits.
- D11: A triggered lifecycle point fails closed into a generic, resumable stage failure, ignoring `on_error` and never
  retrying. This differs from other non-advisory plugins.
- D12: The declared strings (execution kind, reasons, events, files, labels, closing lines) equal today's, so persisted
  files, prompts, and output stay byte-compatible without core aliases.
- D13: Filename reservation and prompt assembly stay in the core but are driven by declarations. The core owns the
  `artifacts/` and `outputs/` namespaces and the prompt layout, and the plugin supplies only names and text.
- D14: A catalog entry's `rules` replace the generic schema messages for its keys only when the entry opts in
  (`diagnostics: rules`).
- D15 (human, attempt 9): Semantic rules are pure functions in the catalog entry in `contracts`, called by the parser
  and the draft collector on every load path. Rejected: injecting plugin validators into every parser entry point.
  Trade-off: the rule code lives in `contracts`, next to the schemas, and not in `packages/plugins`. The plugin owns
  the runtime.
- D16: Activation failures keep the configured `on_error` (default `ignore`). Failures at a triggered point always fail
  the execution and record `on_error: ignore`, so they never create a hold.
- D17: `continue` carries a declared `turn_kind`, so the persisted `turn_kind: repair` and the resume of a cut-off turn
  are unchanged.
- D18: Freeze read-back records `unattended` metadata and runs rules only at a matching extension version. It reads
  legacy bodies through a synthetic version-0 record built only from the entry's pinned `legacy` block, with no plugin
  rules. Rejected: running the current rules on every
  read-back, which could make an old freeze unreadable after a rule change; and never running rules on read-back,
  which would drop today's semantic check of a freeze.

## Verification strategy

- AC1, AC2, AC3:
  - The existing engine characterization, definition, operation, dispatch, cancel-resume, correction-resume, question,
    and resume-gate tests, plus CLI `run` tests, pass unchanged.
  - The `json-baseline` diff may add only `plugin.hook_invoked` and `plugin.decision` events, and it is reviewed.
  - New end-to-end tests with the real registry cover every row of the outcome table. They assert events, stderr
    lines, `status.json` writes, `execution.json`, turn and artifact files, and exit codes. They also cover:
    - a cancellation during each form, which leaves `verify.started` and the cancelled writes;
    - `session continue` after exhaustion, both with the conversation resumed and fresh, comparing the prompt
      byte-for-byte;
    - a question during repair, which keeps the red count;
    - a rerun after `verify_failed`;
    - a process killed during a repair turn: `execution.json` keeps `turn_kind: repair` and `pending_turn`, and
      `session continue` resumes that turn;
    - the failure report linking `verify.last_report`, linking nothing when that file is missing, and the
      `turns/01/verify.md` fallback only for legacy executions without a pointer and with a declared reason;
    - an activation failure with the default `on_error`: no hold, a workflow without verify completes, and a verify
      stage fails as a generic, resumable stage failure.
  - Prompt fixtures captured from today's output for the stage-start section, dependency and route-back lines,
    `Previous verify report`, repair prompts, and closing lines. Failure-report and CLI `verify:` line tests.
- AC4: A structural test that contracts core sets, the workflow parser, kernel, session, engine, prompts templates, and
  the CLI do not reference verify keys, constants, kinds, or texts, except exit rows 6 and 7 and the `verification`
  catalog entry module.
- AC5: Parity tests run every verify diagnostic in today's strict and draft suites through the new path: field
  messages, `requires verify`, the unreadable-`verify` draft case, `role is required`, both `verify.md` collision rules,
  and both graph rules (with an unrelated invalid field). Each expects the same message, path, and code. Tests also
  check that `migent migrate`, the freeze read-back, and a plain `parseWorkflowMapping` call reject well-shaped
  violations: `max_verify` without `verify`, and a bypassable verify stage.
- AC6: Doctor, creation, and resume give exit 2 `extension-plugin-disabled` when the plugin is disabled and the keys are
  set. A workflow with only null verify keys, or none, runs with the plugin disabled.
- AC7: Legacy freeze fixtures, one with a verifying role stage and one with a verify-only stage. `session show`,
  inspection, and `session complete` succeed, and the verify-only stage reads as `kind: verify`. `session continue`
  and `--refresh-workflow` exit 2 `extension-legacy-freeze`, and the freeze is unchanged after a refused refresh.
- Legacy stability: the same fixtures are read with a test catalog in which the `verification` entry has an
  incompatible change: a raised `version`, a renamed trigger, a stricter `rules` (for example rejecting any
  `max_verify`), and a changed field schema, while the pinned `legacy` block is kept. They still read with the same
  stage kinds and values, `session complete` still succeeds, and resume and refresh are still refused. A pin test fails
  when the `legacy` block differs from its literal fixture.
- Freeze round trip:
  - A new session with a verify-only stage and a verifying role stage writes `extensions.verification` with
    `unattended`. It reads back through `readWorkflowFreeze` with the same stage kinds and values, and resumes.
  - A read-back of a version-matched freeze edited to break a rule (`max_verify` without `verify`) is corrupt.
  - A freeze whose recorded `verification` version differs from the catalog still reads for `session show` and is
    refused on resume with `extension-version-changed`.
- Primitives: host tests with a test plugin cover the following:
  - trigger gating;
  - each fail-closed path, its generic failure, and `session continue` recovery for both forms;
  - `continue` looping, `state` persistence across a reply and a restart, and a fresh state in a new execution;
  - rejection of an undeclared kind, reason, or file;
  - `commands.run` gating, `started_event` before the launch, and the deadline excluding command time;
  - `execution.starting` order;
  - commit order.
- Metrics: the existing tests are updated only for the accepted `null` case, and a test pins it.
- Repository checks: `pnpm gate` and `pnpm generate`, with reviewed diffs of the workflow, session-files, exit-code,
  event, and plugin references.

## Risks and mitigations

- **Behavior drift while moving policy, texts, events, and traits.** Mitigation: unchanged characterization tests,
  byte fixtures for every rendered text, and a trait parity test for the four kinds. Formatter and template text is
  moved, not rewritten.
- **A custom catalog without the `verification` entry.** A test passes such a catalog (for example
  `WorkflowParseOptions.extensions`) and skips the rules, so only tests are affected. Mitigation: production callers use
  `PLUGIN_EXTENSIONS` or a recorded freeze catalog, and planning checks the call sites of `extensions:` overrides.
- **Draft parity on partial drafts.** Mitigation: shared graph helpers and parity tests drawn from today's draft suites.
- **The primitives are designed around one user.** Mitigation: a test plugin exercises `execution.starting` and
  `continue` independently of verification.
- **In-flight sessions with verification cannot resume after upgrade.** This is accepted (D3), and release notes must
  call it out.
- **More `plugin.*` events per run, and the loss of `run.verify` as an interception target.** This is accepted (D2).

## References

- `.migent/sessions/61/handoff/1/issue.md`: the triaged issue #175.
- `.migent/sessions/61/executions/0003-review_design--attempt-01/response.md` and
  `.migent/sessions/61/executions/0009-review_design--attempt-02/response.md`, and
  `.migent/sessions/61/executions/0011-review_design--attempt-03/response.md`, and
  `.migent/sessions/61/executions/0014-review_design--attempt-04/response.md`, and
  `.migent/sessions/61/executions/0016-review_design--attempt-05/response.md`: the review findings resolved here.
- `packages/session/README.md`: the rule that files from any past Migent version must stay readable.
- `docs/architecture.md`, `docs/workflows.md` (Verify commands, Conditional stages), `docs/sessions.md` (the freeze and
  resume gate), `docs/human-in-the-loop.md` (questions during repair).
- `packages/plugins/README.md`: the plugin rules and the catalog procedure.
- `packages/contracts/src/extension-catalog.ts`, `extensions.ts`, `plugins.ts`, `workflow.ts`, `session-events.ts`,
  `event-kinds.ts`, `data/exits.ts`, `cli-output.ts`.
- `packages/workflow/src/stage-fields.ts`, `parse.ts`, `extensions.ts`, `artifacts.ts`, `graph.ts`, `diagnostics.ts`,
  `draft/stage.ts`, `draft/graph.ts`.
- `packages/doctor/src/authoring.ts`, `packages/kernel/src/plugin-validation.ts`.
- `packages/session/src/session-freeze.ts`, `freeze-extensions.ts`, `session-store-resume.ts`,
  `session-failure-report.ts`;
  `packages/engine/src/execute-session.ts`.
- `packages/engine/src/execution/handlers.ts`, `role-definition.ts`, `verify-only-definition.ts`, `types.ts`;
  `packages/engine/src/turn-steps.ts`, `run-drive.ts`, `dispatch.ts`, `resume-dispatch.ts`, `views.ts`,
  `plugin-host/dispatch.ts`.
- `packages/kernel/src/verify-runner.ts`, `selection-history.ts`, `selection-stops.ts`, `selection.ts`, `prompt.ts`.
- `packages/prompts/src/index.ts` and `packages/prompts/prompts/stage-start.md.hbs`, `continuation.md.hbs`,
  `execution.md.hbs`, `verify-repair.md.hbs`.
- `packages/cli/src/commands/execute.ts`, `agent.ts`; `packages/plugins/src/metrics/build.ts`.
- Issues #145 and #174: the plugin architecture and the extension mechanism.
