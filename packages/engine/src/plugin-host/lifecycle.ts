import { randomUUID } from 'node:crypto';

import {
  type CommandsRunInput, type CommandsRunResult, type LifecycleHandler, type LifecyclePoint, PluginContextClosed,
  type PluginExtension, type PluginRegistry,
} from '@nodeint/migent-contracts';
import { CancellationRequested, cancellationSignal, utcNow } from '@nodeint/migent-kernel';
import { sessionEventLog } from '@nodeint/migent-session';
import type { StageSpec } from '@nodeint/migent-workflow';

import type {
  EventRecordBuilder, LifecycleBinding, LifecycleHost, LifecycleInvokeResult, LifecycleInvokeSpec,
} from '../lifecycle-host.js';
import { buildCallContext, type PluginRegistrations } from './context.js';
import { recordPluginFailure } from './holds.js';
import { recordHookInvoked } from './interception.js';
import { InvocationState } from './invocation.js';
import { directiveProblem, eventProblem, eventsProblem, type Stamped } from './lifecycle-directive.js';
import type { SelectedPlugin } from './selection.js';

const MS_PER_SECOND = 1000;

/** What the lifecycle host reads from the plugin host. */
export interface LifecycleDeps {
  readonly workspace: string;
  readonly sessionId: string;
  readonly directory: string;
  readonly registry: PluginRegistry;
  /** Selected plugins, in chain order. */
  readonly plugins: () => readonly SelectedPlugin[];
  /** What a plugin registered at activation; absent when it is inactive or its activation failed. */
  readonly registrations: (id: string) => PluginRegistrations | null | undefined;
  readonly timeoutSec: (plugin: SelectedPlugin) => number;
  readonly sources: (plugin: SelectedPlugin) => Parameters<typeof buildCallContext>[0];
}

/** A timer that stops while the plugin waits on `commands.run`, so command time never counts against it. */
class Deadline {
  private timer: NodeJS.Timeout | null = null;
  private remaining: number;
  private startedAt = 0;

  constructor(ms: number, private readonly onExpire: () => void) {
    this.remaining = ms;
    this.resume();
  }

  public pause(): void {
    if (this.timer === null) return;
    clearTimeout(this.timer);
    this.timer = null;
    this.remaining = Math.max(0, this.remaining - (Date.now() - this.startedAt));
  }

  public resume(): void {
    if (this.timer !== null) return;
    this.startedAt = Date.now();
    this.timer = setTimeout(this.onExpire, this.remaining);
  }

  public clear(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }
}

type Settled =
  | { readonly kind: 'ok'; readonly value: unknown }
  | { readonly kind: 'fail'; readonly reason: 'error' | 'timeout'; readonly error: string }
  | { readonly kind: 'cancelled' };

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Runs `done` once `active` has settled, however it settled. */
function settleAfter(active: Promise<unknown>, done: () => void): void {
  active.then(done, done);
}

const detached = <T>(value: T): T => (value === undefined ? value : JSON.parse(JSON.stringify(value)) as T);

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

type RunArgs = {
  readonly selected: SelectedPlugin;
  readonly entry: PluginExtension;
  readonly handler: LifecycleHandler;
  readonly spec: LifecycleInvokeSpec;
};

/** The one command a lifecycle invocation may have running, and whether the invocation is closing. */
type CommandSlot = { active: Promise<unknown> | null; closing: boolean };

type CommandsLive = {
  readonly invocation: InvocationState;
  readonly deadline: Deadline;
  readonly slot: CommandSlot;
  readonly onCancelled: (error: CancellationRequested) => void;
};

type RunResult = {
  readonly outcome: Settled;
  readonly cancelledInside: CancellationRequested | null;
  readonly notes: readonly unknown[];
};

/** The lifecycle host: trigger gating, fail-closed invocation, and directive validation. It names no plugin. */
export class HostLifecycle implements LifecycleHost {
  /** Accepted directives whose verdict `settle` has yet to record, by invocation: stages run concurrently. */
  private readonly pending = new Map<string, {
    readonly plugin: string;
    readonly point: LifecyclePoint;
    readonly directive: { directive: string };
    readonly notes: readonly unknown[];
  }>();

  constructor(private readonly deps: LifecycleDeps) {}

  private entryOf(id: string): PluginExtension | undefined {
    return this.deps.registry.get(id)?.manifest.extensions;
  }

  public turnLines(): Readonly<Record<string, { readonly plain: string; readonly handoff: string }>> {
    const lines: Record<string, { readonly plain: string; readonly handoff: string }> = {};
    for (const id of this.deps.registry.ids()) Object.assign(lines, this.entryOf(id)?.turn_kinds ?? {});
    return lines;
  }

  public progressField(plugin: string): string | null {
    return this.entryOf(plugin)?.progress_field ?? null;
  }

  /** Plugins whose trigger key for `point` is set on the stage, selected ones first, in chain order. */
  public bindings(point: LifecyclePoint, stage: StageSpec | null): readonly LifecycleBinding[] {
    if (stage === null) return [];
    const chained = this.deps.plugins().map((plugin) => plugin.id);
    const ids = [...new Set([...chained, ...this.deps.registry.ids()])];
    return ids.flatMap((id) => {
      const entry = this.entryOf(id);
      const key = point === 'stage.unattended' ? entry?.unattended?.trigger : entry?.triggers?.[point];
      if (key === undefined) return [];
      const value = stage.extensions?.[id]?.[key];
      return value === undefined || value === null ? [] : [{ plugin: id }];
    });
  }

  public async invoke(binding: LifecycleBinding, spec: LifecycleInvokeSpec): Promise<LifecycleInvokeResult> {
    const { plugin: id } = binding;
    const { point, input } = spec;
    const message = `plugin ${id} cannot run ${point} for stage ${input.stage}`;
    const selected = this.deps.plugins().find((plugin) => plugin.id === id);
    const entry = this.entryOf(id);
    const handler = selected === undefined ? undefined : this.deps.registrations(id)?.lifecycle.get(point);
    // No live registration: nothing is invoked, and no plugin.failed is recorded for the missing handler.
    if (selected === undefined || entry === undefined || handler === undefined) return { kind: 'failed', message };
    const invocationId = randomUUID();
    recordHookInvoked(
      { workspace: this.deps.workspace, directory: this.deps.directory }, selected,
      { hook: point, triggerSeq: null, invocationId },
    );
    const { outcome, cancelledInside, notes } = await this.run({ selected, entry, handler, spec });
    // A cancellation inside commands.run already committed the cancelled writes; it is never a plugin failure.
    if (cancelledInside !== null) throw cancelledInside;
    if (outcome.kind === 'cancelled') return outcome;
    const checked = this.checked(entry, outcome, spec);
    if (checked.kind === 'failure') {
      this.recordFailure(selected, { point, invocationId, ...checked.failure, notes });
      return { kind: 'failed', message };
    }
    // The verdict is written by `settle`, after interceptors have run and the events' schemas are checked.
    this.pending.set(invocationId, { plugin: id, point, directive: checked.directive, notes });
    return { kind: 'directive', directive: checked.directive, invocationId };
  }

  /** A failed or invalid invocation, or the detached directive the handler returned. */
  private checked(
    entry: PluginExtension,
    settled: Extract<Settled, { kind: 'ok' | 'fail' }>,
    spec: LifecycleInvokeSpec,
  ):
    | { kind: 'failure'; failure: { reason: 'invalid_intent' | 'error' | 'timeout'; error: string } }
    | { kind: 'directive'; directive: Extract<LifecycleInvokeResult, { kind: 'directive' }>['directive'] } {
    if (settled.kind === 'fail') return { kind: 'failure', failure: { reason: settled.reason, error: settled.error } };
    // Each directive event is validated at one instant and written with that same timestamp.
    const timestamp = utcNow();
    // An event schema covers its log position, which an interceptor can still move: `settle` checks it.
    const problem = directiveProblem(entry, settled.value, {
      point: spec.point, sample: { timestamp, first: 0, record: null }, exists: spec.turnFileExists,
    });
    if (problem !== null) return { kind: 'failure', failure: { reason: 'invalid_intent', error: problem } };
    const directive = detached(settled.value) as { events?: Record<string, unknown>[] };
    if (Array.isArray(directive.events)) {
      directive.events = directive.events.map((event) => ({ ...event, timestamp }));
    }
    return { kind: 'directive', directive: directive as never };
  }

  public settle(
    plugin: string,
    directive: {
      readonly point: LifecyclePoint; readonly stage: string; readonly events: unknown; readonly invocationId: string;
    },
    record: EventRecordBuilder,
  ): string | null {
    const entry = this.entryOf(plugin);
    const selected = this.deps.plugins().find((item) => item.id === plugin);
    const pending = this.pending.get(directive.invocationId);
    this.pending.delete(directive.invocationId);
    const message = `plugin ${plugin} cannot run ${directive.point} for stage ${directive.stage}`;
    // Fail closed: a verdict that is missing or belongs to another plugin or point is never taken for success.
    if (entry === undefined || selected === undefined || pending === undefined) return message;
    if (pending.plugin !== plugin || pending.point !== directive.point) return message;
    // Interceptors have written their records by now: the verdict is the next append and the events
    // follow it. Each event is checked with the timestamp it was stamped with, which the applier writes.
    const stamped = Array.isArray(directive.events) ? directive.events as readonly Record<string, unknown>[] : [];
    const timestamp = typeof stamped[0]?.timestamp === 'string' ? stamped[0].timestamp : utcNow();
    const bare = stamped.map(({ timestamp: _stamp, ...event }) => event);
    const problem = eventsProblem(entry, Array.isArray(directive.events) ? bare : directive.events, {
      timestamp, first: 1, record,
    });
    if (problem === null) {
      this.recordDecision(selected, { ...pending, invocationId: directive.invocationId });
      return null;
    }
    this.recordFailure(selected, {
      point: pending.point, invocationId: directive.invocationId, reason: 'invalid_intent', error: problem,
      notes: pending.notes,
    });
    return message;
  }

  public eventProblem(plugin: string, item: unknown, stamp: Stamped): string | null {
    const entry = this.entryOf(plugin);
    return entry === undefined ? `plugin ${plugin} declares no events` : eventProblem(entry, item, stamp);
  }

  private commandsFor(args: RunArgs, live: CommandsLive): (request: CommandsRunInput) => Promise<CommandsRunResult> {
    const { selected, entry, spec } = args;
    const { invocation, deadline, slot } = live;
    const launch = (request: CommandsRunInput): Promise<CommandsRunResult> => {
      if (selected.manifest.uses.commands !== true) {
        return Promise.reject(new Error(`Plugin "${selected.id}" did not declare uses.commands.`));
      }
      if (!invocation.open) return Promise.reject(new PluginContextClosed('commands.run'));
      // One command at a time owns the execution's process endpoint, and none starts once the invocation is closing.
      if (slot.closing) return Promise.reject(new Error('The invocation is finishing, so no command can start.'));
      if (slot.active !== null) return Promise.reject(new Error('commands.run is already running for this invocation.'));
      // Both records are checked where they are stamped and written; only their declarations are checked here.
      const declared = (kind: string): boolean => entry.events?.some((item) => item.kind === kind) === true;
      const undeclared = [request.started_event.kind, request.heartbeat_event.kind].find((kind) => !declared(kind));
      if (undeclared !== undefined) return Promise.reject(new Error(`event "${undeclared}" is not declared`));
      deadline.pause();
      const running = spec.commands(detached(request));
      slot.active = running;
      settleAfter(running, () => { if (slot.active === running) slot.active = null; });
      const returned = running.then(
        (result) => deepFreeze(detached(result)),
        (error: unknown) => {
          if (error instanceof CancellationRequested) live.onCancelled(error);
          throw error;
        },
      ).finally(() => {
        if (invocation.open) deadline.resume();
      });
      return returned;
    };
    // The host observes every promise it hands out, refusals included, so a handler that leaves one unawaited
    // cannot crash the process. A handler that awaits it still sees the rejection.
    return (request) => {
      const returned = launch(request);
      returned.catch(() => undefined);
      return returned;
    };
  }

  private run(args: RunArgs): Promise<RunResult> {
    const { selected, handler, spec } = args;
    const invocation = new InvocationState();
    const timeoutSec = this.deps.timeoutSec(selected);
    let cancelledInside: CancellationRequested | null = null;
    // The command running right now. Nothing settles while it runs, so its process is stopped and its endpoint cleared.
    const slot: CommandSlot = { active: null, closing: false };
    const frozenInput = deepFreeze({
      ...detached(spec.input),
      keys: detached(spec.stage?.extensions?.[selected.id] ?? {}),
    });
    return new Promise((resolve) => {
      let settled = false;
      const finish = (outcome: Settled): void => {
        if (settled) return;
        settled = true;
        invocation.close();
        deadline.clear();
        off();
        resolve({ outcome, cancelledInside, notes: invocation.notes });
      };
      /** Settles once a running command has cleaned up; a handler that returns with one running did not finish. */
      const settleOnceIdle = (outcome: Settled): void => {
        const { active } = slot;
        if (active === null) {
          finish(outcome);
          return;
        }
        slot.closing = true;
        const final: Settled = outcome.kind === 'ok'
          ? { kind: 'fail', reason: 'error', error: 'The handler finished while a command was still running.' }
          : outcome;
        settleAfter(active, () => { finish(final); });
      };
      const deadline = new Deadline(timeoutSec * MS_PER_SECOND, () => {
        finish({ kind: 'fail', reason: 'timeout', error: `The hook did not finish within ${timeoutSec}s.` });
      });
      const off = cancellationSignal().onCancel(() => { settleOnceIdle({ kind: 'cancelled' }); });
      const run = this.commandsFor(args, {
        invocation, deadline, slot, onCancelled: (error) => { cancelledInside = error; },
      });
      const base = buildCallContext(this.deps.sources(selected), invocation, null);
      const call = Object.freeze({ ...base, commands: Object.freeze({ run }) });
      const onValue = (value: unknown): void => { settleOnceIdle({ kind: 'ok', value }); };
      const onError = (error: unknown): void => {
        if (error instanceof CancellationRequested) settleOnceIdle({ kind: 'cancelled' });
        else settleOnceIdle({ kind: 'fail', reason: 'error', error: messageOf(error) });
      };
      Promise.resolve().then(() => handler(frozenInput, call)).then(onValue, onError);
    });
  }

  private recordFailure(
    plugin: SelectedPlugin,
    failure: {
      point: string; invocationId: string; reason: 'error' | 'timeout' | 'invalid_intent'; error: string;
      notes: readonly unknown[];
    },
  ): void {
    // The host applies ignore whatever the configured value, so a failed invocation never creates a hold.
    recordPluginFailure(this.deps.workspace, this.deps.sessionId, {
      plugin: plugin.id, hook: failure.point, invocationId: failure.invocationId, reason: failure.reason,
      error: failure.error, onError: 'ignore', notes: failure.notes,
    });
  }

  private recordDecision(
    plugin: SelectedPlugin,
    decision: { point: string; invocationId: string; directive: { directive: string }; notes: readonly unknown[] },
  ): void {
    sessionEventLog.record(this.deps.directory, {
      event: 'plugin.decision',
      timestamp: utcNow(),
      data: {
        plugin: plugin.id, invocation_id: decision.invocationId,
        proposed: [{ kind: 'lifecycle', point: decision.point, directive: decision.directive.directive }],
        results: [],
        ...(decision.notes.length === 0 ? {} : { notes: decision.notes }),
      },
    });
    sessionEventLog.commit(this.deps.workspace, this.deps.directory);
  }
}
