# @nodeint/migent-plugins

> For installation and usage, see [the Migent CLI on npm](https://www.npmjs.com/package/@nodeint/migent).

First-party Migent plugins and their static registry. Internal; no stable public API.

## Rules

- Leaf package: import only `@nodeint/migent-contracts`. Only `cli` depends on this package.
- Plugins propose and the core decides: a handler returns proposals and never receives the session lock, store
  handles or execution state. See [docs/architecture.md](../../docs/architecture.md).
- A plugin is `{ manifest, activate }`. `activate` registers handlers and interceptors through the activation
  context; each handler gets its own per-invocation `call` context. Keep per-invocation state out of module
  scope: two stages can run one handler concurrently. The core writes an artifact and then records it, so a
  handler must not assume a written file has a `plugin.decision`; `session show` reports the ones that lack it.
- `call.session.snapshot()`, `resumeFacts()` and `artifacts()` (plugin API 1.3) need `uses.session`. `artifacts()`
  returns bounded stage artifact content (32 KiB per file, 128 KiB in total, newest executions first). Never cache
  their result across invocations: a changed read makes the core discard the result and re-run the handler once,
  then record `stale`.
- A plugin reads only its own response extension payload: `execution.response_extension` in an `execution.finished`
  hook input (`null` when it has none), and `responseExtension` on each snapshot execution row (absent when it has
  none). No other plugin's payload appears there. Reading it adds no freshness rule.
- To claim keys on workflows, stages, agents, or roles, add one entry to `PLUGIN_EXTENSIONS` in
  `@nodeint/migent-contracts` and repeat it as the manifest's `extensions`. `createPluginRegistry` rejects a manifest
  that differs from its catalog entry or omits it. Raise the entry's `version` only for an incompatible schema change.
  Read the frozen values with `config.extensions.workflow()`, `.stage(id)`, `.agent(stageId)`, and
  `.role(name)`: each returns only the calling plugin's keys, or `null`. The snapshot and `config.core` never include them.
- Register a plugin in `src/registry.ts`. The first-party plugins are `metrics` (replaces the former core seal),
  `prompt_cache_ttl` (the prompt-cache resume policy) and `next` (asks stages of workflows with `downstream` for a
  recommendation and records them), all `defaultEnabled`. Opt out with `plugins.<id>.enabled: false`.
- `summarizer` is advisory and opt-in (`defaultEnabled` unset). It reads the snapshot and `artifacts()`, makes one agent
  call, and proposes `summary.md` in `replace` mode; the host applies it even after later events. It writes the header
  and title line itself. Keep `src/summarizer/build.ts` and `render.ts` pure.
- `autotitle` is advisory and opt-in (`defaultEnabled` unset, plugin API 1.4, `uses.title`). It makes one agent call on
  `session.started` for a new session, never an activated prepared one, and proposes a `title`. The core owns
  eligibility and the write. Keep `src/autotitle/build.ts` and `clean.ts` pure.
- A catalog entry may also declare (plugin API 1.5; each declaration is optional and static):
  - `triggers`: the stage key whose non-null value triggers each lifecycle point; `unattended`: the key and
    execution kind of a role-less stage;
  - `events` (kind, schema, traits `folds`, `skipsStatusWrite`, `stderr`, `stream`), `reasons` (each with a class
    `held_conversation` or `held_rerun`), `files` (reserved names, report file and pointer, labels), `progress_field`,
    and `turn_kinds` (with closing lines);
  - `enforced: true`: a non-null value of any claimed stage key while the plugin is disabled or unregistered is
    refused by doctor, creation, and resume (`extension-plugin-disabled`, exit 2);
  - `legacy`: an immutable description of freezes written before the plugin owned its keys.
- Semantic rules of an entry are a pure `rules(view)` in `contracts`, next to its schemas. `view` is a detached
  workflow view whose fields are tri-state (`valid`, `invalid`, `absent`); the strict parser supplies only `valid`.
  The parser and the draft collector call it for every catalog entry, whatever the enablement, so every load path
  runs it. `diagnostics: rules` replaces the generic `Missing or invalid` issues for the entry's keys with its
  problems. Freeze read-back runs an entry's `rules` only when the recorded extension version equals the current one.
- A plugin that declares `uses.lifecycle` registers at most one handler per point with `call.lifecycle.on` at
  activation, and may run shell commands inside a handler with `call.commands.run` when it declares `uses.commands`
  (plugin API 1.5). A handler returns a directive (`proceed`, `continue`, or `fail`); the core validates it against the
  catalog entry's declared events, reasons, files, progress field, and turn kinds. A triggered point that cannot run
  fails the stage and never holds the session. See [Architecture](../../docs/architecture.md).
- A plugin may declare a pure `validate(input)` (plugin API 1.1). `migent doctor`, session creation, and role creation
  call it for every enabled plugin and refuse the problems it returns.
- A plugin may declare a pure `responseContract(input)` (plugin API 1.2) that returns `{ required, instructions }` or
  `null` for each stage when the session freezes. It needs a catalog entry with a `response` field whose only key is
  the plugin id; `createPluginRegistry` rejects a mismatch, or the member on an API below 1.2. A throw or an invalid
  result stops session creation with `plugin-response-contract-invalid`. It is not evaluated on resume.

## Key symbols

| Symbol | File | Purpose |
| --- | --- | --- |
| `createPluginRegistry`, `PluginRegistry` | `src/registry.ts` | Static registry of plugins by manifest id |
| `metricsPlugin`, `metricsManifest`, `buildMetrics` | `src/metrics/` | Session metrics plugin, its manifest and the pure document builder |
| `METRICS_PLUGIN_ID`, `METRICS_ARTIFACT_NAME` | `src/metrics/index.ts` | Names the CLI reader builds the artifact path from |
| `nextPlugin`, `nextResponseContract`, `buildRecommendations` | `src/next/` | Stage recommendations plugin: the pure response contract, the pure document builder, and the `execution.finished` handler |
| `NEXT_PLUGIN_ID`, `NEXT_ARTIFACT_NAME` | `src/next/index.ts` | Names a reader builds the `recommendations.json` path from |
| `summarizerPlugin`, `buildPrompt`, `renderSummary`, `summaryHeader` | `src/summarizer/` | Session summary plugin: pure prompt builder, header and title rendering, `validate.ts` for duplicate triggers, and the trigger handlers |
| `autotitlePlugin`, `buildTitlePrompt`, `cleanTitle` | `src/autotitle/` | Session title plugin: pure prompt builder and output cleanup |
| `SUMMARIZER_PLUGIN_ID`, `SUMMARIZER_ARTIFACT_NAME` | `src/summarizer/index.ts` | Names a reader builds the `summary.md` path from |
| `promptCacheTtlPlugin` (via the registry) | `src/prompt-cache-ttl/` | Prompt-cache expiry policy: `policy.ts` (pure selection and expiry), `validate.ts`, and the `conversation.resume` interceptor |
