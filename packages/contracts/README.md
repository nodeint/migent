# @nodeint/migent-contracts

> For installation and usage, see [the Migent CLI on npm](https://www.npmjs.com/package/@nodeint/migent).

Public data contracts for Migent as [TypeBox](https://github.com/sinclairzx81/typebox) schemas with
derived TypeScript types: every `--json` / `-o json` payload, config and workflow file structure,
exit codes, and environment variables.

## Rules

- This is the only stable API. Additive changes ship in minor releases; a breaking wire change needs a
  major release.
- Contracts also holds type-only internal seams: the client contract in `src/cli-client.ts` and
  `PluginExecutionRow`. They are not wire contracts and carry no stability guarantee beyond the packages'
  "no stable public API" status.
- Leaf package: the only runtime dependency is `typebox`. Import no other Migent package.
- Output objects stay open; consumers ignore unknown fields. Workflow input objects are closed; config is
  closed only where the schema says so. Structure only. The pure semantic rules of a catalog entry live in
  `contracts` next to its schemas (`PluginExtension.rules`); every other semantic rule stays in the kernel.
- `session metrics` and `session follow --json` records are passthrough ("any JSON object"); `KNOWN_SHAPES`
  is opt-in description, never a guarantee.
- Session files and `events.jsonl` events are described by `SESSION_FILES` and `SESSION_EVENTS`, each with a
  stability class. `guaranteed`: a breaking change needs a major release, and a format change bumps
  `schema_version` and adds a union member. `known`: an opt-in description, never a guarantee. Historical and
  current forms of an older file or client event are both exported.
- Writers and producers are checked against these registries (`test/producer-inventory.test.ts`): a new event
  name, templated event head, or persisted file name must be registered in `SESSION_EVENTS`,
  `SESSION_EVENT_TEMPLATES`, `SESSION_FILES`, or `SESSION_FILE_EXCLUSIONS`. The inventory reads literals and
  template suffix types. It cannot see a name built at run time, so keep names literal.
- `@nodeint/migent-contracts/data` holds plain data (version constants, exit catalog, status unions) and does
  not load `typebox`. The root export re-exports all of it.
- Core-only: `CONFIG_SECTIONS`, `EVENT_KIND_TRAITS`, `EXIT_CATALOG`, and `SESSION_STATUS_CATALOG` are owned by
  the core; no runtime registration. See [docs/architecture.md](../../docs/architecture.md).
- Plugin API 1.5 (`PLUGIN_API_VERSION`) adds the lifecycle declarations of a catalog entry and the directive types
  (`LifecycleDirective`, `LifecycleInvocationInput`). Nothing in contracts runs them.
- Plugin API 1.1 (`PLUGIN_API_VERSION`) adds an optional `Plugin.validate`, a pure function from the plugin's options,
  agents and stages to problems. A plugin written for 1.0 stays valid. `PluginValidationInput` and
  `PluginValidationProblem` describe it.
- Every Migent environment variable is listed in `ENV_CATALOG`.
- After changing a schema, `ENV_CATALOG`, `EXIT_CATALOG`, or `SESSION_STATUS_CATALOG`, run `pnpm generate` and commit
  `schemas/` and
  `docs/reference/`. Do not edit either by hand; a test fails when they are stale. Each `$id` is the raw
  GitHub URL on `main`, so a new schema resolves there only after a release.

## Key symbols

| Symbol | File | Purpose |
| --- | --- | --- |
| `CLI_CONTRACTS` | `src/cli-output.ts` | Schema per CLI JSON payload |
| `ConfigLayer`, `EffectiveConfig` | `src/config.ts` | One config file; merged config |
| `WorkflowDocumentInput` | `src/workflow.ts` | Authored workflow at current `schema_version` |
| `EXIT_CATALOG` | `src/exits.ts` | Exit codes per command family; CLI help is built from it |
| `SESSION_STATUS_CATALOG`, `SessionStatusEntry` | `src/session-status.ts` | One row per session status: kind, precedence, exit, flags, resolution |
| `SESSION_FILES`, `SESSION_EVENTS` | `src/index-registry.ts` | Schema, class and framing per session file; one schema per event name |
| `SESSION_EVENT_TEMPLATES`, `SESSION_FILE_EXCLUSIONS` | `src/index-registry.ts` | Templated event heads the inventory checks; persisted names left undescribed, with reasons |
| `SessionManifest`, `SessionStatusFile`, `SessionExecution`, `SessionEvent` | `src/session-files.ts`, `src/session-events.ts` | TypeBox schemas and `Static` types of the session files and events |
| `FIXED_LIFECYCLE_EVENTS`, `STATUS_LIFECYCLE_EVENTS`, `RESUME_EVENTS`, `SESSION_CLIENT_EVENT_FORMS` | `src/session-events.ts` | Per-event schemas with concrete types, keyed by event name. Client events expose `schema`, `current` and `historical`. Types: `SessionEventRecord<N>`, `ClientEventCurrent<N>`, `ClientEventHistorical<N>`, `SessionEventName` |
| `EVENT_KIND_TRAITS`, `eventKindTraits`, `EventKindTraits` | `src/event-kinds.ts` | Read-only trait registry per event kind (`stream`, `folds`, `skipsStatusWrite`, `stderr`), covering every `SESSION_EVENT_SCHEMAS` kind. Kernel, adapters, session and engine read traits here instead of keeping their own lists |
| `CONFIG_SECTIONS`, `ConfigSection`, `EntryClassifier`, `assertConfigSections` | `src/config-sections.ts` | Static, core-owned list of namespaced config sections (key, TypeBox schema, `deep`/`replace` merge, `frozen`/`live`/`per_entry` freeze). Empty today; keys must match `^[a-z][a-z0-9_]*$` and may not be a core or legacy key, and the module asserts this on load. There is no runtime registration API |
| `PLUGIN_EXTENSIONS`, `PluginExtension`, `ExtensionCatalog`, `extensionCatalogIssues`, `extensionKeys`, `extensionOwner`, `withExtensionProperties` | `src/extension-catalog.ts`, `src/extensions.ts` | Static, core-owned catalog of the flat keys a plugin claims on workflows, stages, agents, and roles (one object schema per level, plus an integer `version`). Also holds a `response` level (one key, equal to the plugin id, whose schema is the handoff payload schema). Holds the `prompt_cache_ttl` entry (agent `policy`, stage `on_expired`). `*_CORE_PROPERTIES` (`WORKFLOW_`, `STAGE_`, `ROLE_`, `AGENT_`) hold the core properties; the exported workflow, stage, role, and agent shapes are the core properties plus the catalog keys. The module asserts the catalog on load. No runtime registration API |
| `PluginExtension` declarations, `RuleView`, `RuleProblem`, `LIFECYCLE_POINTS`, `REASON_CLASSES` | `src/extension-catalog.ts` | The optional declarations of an entry: `triggers`, `unattended`, `events`, `reasons`, `files`, `progress_field`, `turn_kinds`, `rules`, `diagnostics`, `enforced`, `legacy` |
| `dependencyClosure`, `completionPoints`, `definiteConditionalReach` | `src/catalog-graph.ts` | Pure graph helpers over a `RuleView`, shared by catalog `rules` |
| `eventRegistry`, `EventRegistryEntry` | `src/event-kinds.ts` | The core event kinds then the kinds a catalog declares, each with its schema and traits from one list. `SESSION_EVENTS` and `EVENT_KIND_TRAITS` derive from it; `extensionCatalogIssues` rejects a declared kind that repeats or takes a core name |
| `./data` | `src/data/` | Typebox-free subpath: `EXIT_CATALOG`, `ExecutionStatus`, `StageOutcomeStatus`, version constants |
| `ENV_CATALOG` | `src/env.ts` | `MIGENT_DEBUG`, `MIGENT_NO_INPUT`, `MIGENT_HOME`, `DISABLE_TELEMETRY` |
| `KNOWN_SHAPES` | `src/known-shapes.ts` | Opt-in shapes for passthrough files |
| `isValid`, `validationIssues` | `src/validate.ts` | Validate a value against a schema |
| `pnpm generate` | `src/generate/` | Writes `schemas/` and `docs/reference/` |
