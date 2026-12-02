# @nodeint/migent-engine

> For installation and usage, see [the Migent CLI on npm](https://www.npmjs.com/package/@nodeint/migent).

Workflow execution for Migent: stage dispatch, agent runs, verification, and views. Depends on the kernel
and session. Internal; no stable public API.

## Rules

- Session file formats belong to `@nodeint/migent-session`; use its store, event, and fold functions, and
  write any session file with the kernel's atomic writers.
- Core-only: `runExecuteLoop`, `AgentToolRunner`, the operation runtime, and the execution layer stay internal.
  The runtime never imports `src/execution/`; only `ExecutionApplier` writes execution state.
  See [docs/architecture.md](../../docs/architecture.md).
- Exit codes come from `EXECUTE_EXIT_CODES` / contracts `EXIT_CATALOG`.

## Execution boundary

- Handlers propose changes; `ExecutionApplier` alone commits them, synchronously and in list order.
  `agent.turn` gates a fresh reply itself; `reply.gate` gates a saved reply on resume.
- The session lock and the global cancellation request belong to the session layer
  (persisted lifecycle: [Sessions](../../docs/sessions.md)). A handler observes cancellation only in the provider or
  the verify runner, commits the cancelled writes through the applier, and rethrows.
- A process death in the middle of a commit is not recovered. That limit is unchanged from before the runtime, and
  its recovery is deferred.
- With `MIGENT_DEBUG` set, each runtime decision goes to the execution's `debug.log` and stderr.

## Key symbols

| Symbol | File | Purpose |
| --- | --- | --- |
| `executeNamedWorkflow`, `DEFAULT_MAX_DISPATCHES` | `src/execute.ts` | Run a workflow |
| `dispatchNamedStage`, `resolveResumeExecution` | `src/dispatch.ts` | Dispatch one stage |
| `AgentToolRunner` | `src/agent-runner.ts` | Run an agent turn |
| `OperationRuntime` | `src/runtime/operation-runtime.ts` | Generic operation cycle |
| `runRoleExecution`, `roleDefinition`, `verifyOnlyDefinition`, `ExecutionApplier` | `src/execution/` | Role and verify-only executions on the runtime; the applier is the single writer |
| `targetFromAgent`, `bindTarget`, `invokeOnce` | `src/agent-invocation.ts` | Resolve a live agent, bind a target to its client, run one provider turn with no stage (no production caller yet) |
| `HostLifecycle` | `src/plugin-host/lifecycle.ts` | Trigger gating, fail-closed invocation, and directive validation of plugin lifecycle points |
| `createLifecycleOperation`, `createCommandsOperation`, `OperationRuntime.invokeNested` | `src/execution/lifecycle-handler.ts`, `src/runtime/operation-runtime.ts` | One plugin per `lifecycle.run` cycle, each directive committed before the next; `commands.run` is its own operation, started from a handler through `invokeNested` under the same policy and interception |
| `runUnattendedStage`, `unattendedKindOf`, `unattendedDefinition` | `src/unattended.ts`, `src/execution/unattended-definition.ts` | Run a stage of a declared unattended kind: no conversation, no client, rerun on resume |
| `HostInterceptorChain` | `src/plugin-host/interception.ts` | Adapt registered interceptors into the runtime's `InterceptorChain`, in frozen chain order; failures follow `on_error` |
| `readsStale`, `freshEvidence` | `src/plugin-host/evidence.ts` | Core-captured read evidence for `call.session` and its freshness check |
| `PluginHost` | `src/plugin-host/dispatch.ts` | Run plugin hooks for one run: triggers, deadline, activation, proposal application, failure policy |
| `completeSessionManually` | `src/complete-manually.ts` | `session complete`: take the lock, select plugins (none, with a warning, when selection fails), complete inside a plugin scope |
| `withPluginScope` | `src/plugin-host/scope.ts` | Start, run an action that holds the session lock, then drain and close the host before the caller releases the lock |
| `ensureRoleSessionFreeze`, `withRolePluginScope` | `src/role-scope.ts` | Record a role session's freeze before its first execution, and run a role action in a plugin scope selected from that freeze |
| `ProviderEventReporter` | `src/provider-events.ts` | Provider events |
| `getWorkflowView`, `getConfigView` | `src/views.ts` | Read-only views |
| `evaluateRunWhen`, `runVerifyOnlyStage` | `src/run-when.ts`, `src/verify-only.ts` | `run_when` conditions, verify-only stages |
