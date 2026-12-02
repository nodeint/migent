import type {
  CommandsRunInput, CommandsRunResult, LifecycleDirective, LifecycleInvocationInput, LifecyclePoint,
} from '@nodeint/migent-contracts';
import type { DeclaredTurnLines } from '@nodeint/migent-prompts';
import type { StageSpec } from '@nodeint/migent-workflow';

/** A plugin whose trigger key is set on a stage for a lifecycle point. */
export type LifecycleBinding = { readonly plugin: string };

/** What one invocation came to: a validated directive, or a fail-closed message for a generic stage failure. */
export type LifecycleInvokeResult =
  | { readonly kind: 'directive'; readonly directive: LifecycleDirective; readonly invocationId: string }
  | { readonly kind: 'failed'; readonly message: string }
  /** The run was cancelled while the handler ran outside commands.run; the caller commits the cancelled writes. */
  | { readonly kind: 'cancelled' };

/** What a caller stamps an event with, and the record it would be logged as, `ahead` appends from now. */
export type EventRecordBuilder = (
  draft: { readonly event: string; readonly summary: string | null; readonly details: Readonly<Record<string, unknown>>;
    readonly timestamp: string },
  ahead: number,
) => Record<string, unknown>;

export type LifecycleInvokeSpec = {
  readonly point: LifecyclePoint;
  readonly stage: StageSpec | null;
  /** The invocation input without keys, which the host reads from the stage's frozen values. */
  readonly input: Omit<LifecycleInvocationInput, 'keys'>;
  /** The core's `commands.run`, bound to the execution. Cancellation propagates through it. */
  readonly commands: (input: CommandsRunInput) => Promise<CommandsRunResult>;
  /** Whether a file of this turn is already on disk, so a `publish` can be checked before it is accepted. */
  readonly turnFileExists: (name: string) => boolean;
  /** Builds the record the log would append for an event of this execution, to check it against its schema. */
  readonly record: EventRecordBuilder;
};

/** What the execution layer reads from the plugin host. It names no plugin. */
export interface LifecycleHost {
  /**
   * Checks an accepted directive's events against their declared schemas at the log position they will get, after
   * any interceptor has written its records. A mismatch records one ignored `plugin.failed` and returns the generic
   * failure message; null when every event fits.
   */
  settle(
    plugin: string,
    directive: {
      readonly point: LifecyclePoint; readonly stage: string; readonly events: unknown; readonly invocationId: string;
    },
    record: EventRecordBuilder,
  ): string | null;
  /** Closing lines of every declared turn kind. */
  turnLines(): DeclaredTurnLines;
  /** The top-level `execution.json` field a plugin writes through `progress`, or null. */
  progressField(plugin: string): string | null;
  /** Plugins, in chain order, whose trigger key for `point` is set (non-null) on the stage. */
  bindings(point: LifecyclePoint, stage: StageSpec | null): readonly LifecycleBinding[];
  invoke(binding: LifecycleBinding, spec: LifecycleInvokeSpec): Promise<LifecycleInvokeResult>;
  /** The problem with an event a command run is about to record, or null when its declared schema accepts it. */
  eventProblem(
    plugin: string,
    item: unknown,
    stamp: { readonly timestamp: string; readonly ahead: number; readonly record: EventRecordBuilder },
  ): string | null;
}
