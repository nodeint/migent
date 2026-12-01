import type { TObject, TProperties, TSchema } from 'typebox';
import Type from 'typebox';

/**
 * Plugin extensions: flat keys that a plugin claims on a workflow, stage, agent, or role, next to the core
 * keys. Pure data, declared in the static `PLUGIN_EXTENSIONS` catalog. Contracts, the workflow parser, the
 * kernel, and the session freeze all derive their valid keys from one catalog, and none imports the plugin
 * that owns an entry. This module has no dependency on the core key sets; `extensions.ts` checks them.
 */

/**
 * `response` is not a config level: its one key, equal to the plugin id, is a top-level key of the `complete`
 * handoff document, and its schema is the payload schema.
 */
export const EXTENSION_LEVELS = ['workflow', 'stage', 'agent', 'role', 'response'] as const;
export type ExtensionLevel = (typeof EXTENSION_LEVELS)[number];

/** A plugin id and a claimed key match this pattern. */
export const EXTENSION_KEY_PATTERN = /^[a-z][a-z0-9_]*$/;

/** The lifecycle points a plugin may register for (plugin API 1.5). */
export const LIFECYCLE_POINTS = ['execution.starting', 'outcome.proposed', 'stage.unattended'] as const;
export type LifecyclePoint = (typeof LIFECYCLE_POINTS)[number];

/** How the core treats a declared failure reason: `held_conversation` exits 6, `held_rerun` exits 7. */
export const REASON_CLASSES = ['held_conversation', 'held_rerun'] as const;
export type ReasonClass = (typeof REASON_CLASSES)[number];

/** Traits of a declared event kind, in the vocabulary of `EventKindTraits`. Each defaults to false. */
export interface DeclaredEventTraits {
  readonly folds?: boolean;
  readonly skipsStatusWrite?: boolean;
  readonly stderr?: boolean;
  readonly stream?: boolean;
}

export interface DeclaredEvent {
  readonly kind: string;
  /** The schema of the whole event record, as in `SESSION_EVENT_SCHEMAS`. */
  readonly schema: TSchema;
  readonly traits?: DeclaredEventTraits;
}

/** Turn and artifact file names, report linking, and prompt labels a plugin declares. */
export interface DeclaredFiles {
  /** Reserved names: an artifact `file` may not equal one. */
  readonly names: readonly string[];
  /** The report file name and the dotted pointer inside the progress field used by failure reporting. */
  readonly report?: { readonly file: string; readonly pointer: string };
  /** Label for a completed dependency or a router whose trigger key is set. */
  readonly upstream_label?: string;
  /** Label of the CLI line printed for a `held_rerun` stop. */
  readonly cli_label?: string;
}

export interface DeclaredTurnKind {
  readonly plain: string;
  readonly handoff: string;
}

/** One field in the detached workflow view. The strict path supplies only `valid`. */
export type RuleField<T> =
  | { readonly state: 'valid'; readonly value: T }
  | { readonly state: 'invalid' }
  | { readonly state: 'absent' };

export interface RuleStageView {
  readonly id: string;
  readonly index: number;
  readonly has_role: RuleField<boolean>;
  readonly depends_on: RuleField<readonly string[]>;
  /** Route targets of every decision, `complete` included. */
  readonly routes: RuleField<readonly string[]>;
  readonly run_when: RuleField<boolean>;
  /** The entry's raw stage keys present on the stage. */
  readonly keys: Readonly<Record<string, RuleField<unknown>>>;
}

export interface RuleView {
  readonly schema_version: number;
  /** Legacy `completion.stage` before schema 2, else null. */
  readonly completion_stage: string | null;
  readonly stages: readonly RuleStageView[];
  /** True when every declared stage is in `stages`. Always true on the strict path. */
  readonly complete: boolean;
}

export interface RuleProblem {
  readonly message: string;
  readonly path: readonly (string | number)[];
  readonly code?: string;
}

export interface PluginExtension {
  /** Plugin id. Matches `EXTENSION_KEY_PATTERN`; at most one entry per plugin. */
  readonly plugin: string;
  /** Positive integer. The plugin raises it only when its extension schemas change incompatibly. */
  readonly version: number;
  /** At most one object schema per level. Its property names are the keys the plugin claims there. */
  readonly fields: { readonly [Level in ExtensionLevel]?: TObject };
  /** The stage key whose non-null value triggers each lifecycle point for a stage. */
  readonly triggers?: { readonly [Point in LifecyclePoint]?: string };
  /** A role-less stage is unattended when exactly one entry's trigger is set. Executions record `execution_kind`. */
  readonly unattended?: { readonly trigger: string; readonly execution_kind: string };
  readonly events?: readonly DeclaredEvent[];
  /** Failure reasons the plugin may set, with the class that drives scheduling and exit codes. */
  readonly reasons?: Readonly<Record<string, ReasonClass>>;
  readonly files?: DeclaredFiles;
  /** The top-level `execution.json` field the plugin writes through `progress`. */
  readonly progress_field?: string;
  readonly turn_kinds?: Readonly<Record<string, DeclaredTurnKind>>;
  /** Pure semantic rules over the detached workflow view. Runs on every load path. */
  readonly rules?: (view: RuleView) => readonly RuleProblem[];
  /** `rules` replaces the generic schema issues for the entry's keys. */
  readonly diagnostics?: 'rules';
  /** A non-null value of any key while the plugin is disabled or unregistered is refused. */
  readonly enforced?: boolean;
  /** Historical description of freezes written before the plugin took over its keys. Immutable. */
  readonly legacy?: {
    readonly keys: readonly string[];
    readonly unattended: { readonly trigger: string; readonly execution_kind: string } | null;
  };
}

export type ExtensionCatalog = readonly PluginExtension[];

/** What an expired prompt cache does: `ask` stops for a human, `fresh` starts anew, `resume` resumes anyway. */
export const PROMPT_CACHE_TTL_ACTIONS = ['ask', 'fresh', 'resume'] as const;

/** Defined here, not in `config.ts`, which imports this module. */
const PromptCacheTtlAgent = Type.Object(
  { policy: Type.Optional(Type.String({ pattern: '\\S', description: 'The name of a `plugins.prompt_cache_ttl.policies` entry.' })) },
  { additionalProperties: false, description: 'Selects the prompt cache policy of the agent.' },
);

const PromptCacheTtlStage = Type.Object(
  { on_expired: Type.Optional(Type.Union(PROMPT_CACHE_TTL_ACTIONS.map((action) => Type.Literal(action)), {
    description: 'What this stage does when the prompt cache may have expired.',
  })) },
  { additionalProperties: false, description: 'Overrides the policy action for this stage.' },
);

/** One stage's recommendation: a downstream workflow id, or `null` to abstain, with a one-line reason. */
const NextRecommendation = Type.Object(
  {
    workflow: Type.Union([Type.String({ pattern: String.raw`^\S+$`, description: 'A workflow id.' }), Type.Null()], {
      description: 'The recommended downstream workflow id, or `null` to abstain.',
    }),
    reason: Type.String({ pattern: String.raw`^[^\r\n]*\S[^\r\n]*$`, description: 'A short, non-blank, single-line reason.' }),
  },
  { additionalProperties: false, description: 'The downstream workflow this stage recommends running next.' },
);

/** Static and core-owned. A feature adds its entry here. */
export const PLUGIN_EXTENSIONS: ExtensionCatalog = [
  {
    plugin: 'prompt_cache_ttl',
    version: 1,
    fields: {
      agent: Type.Object({ prompt_cache_ttl: PromptCacheTtlAgent }),
      stage: Type.Object({ prompt_cache_ttl: PromptCacheTtlStage }),
    },
  },
  { plugin: 'next', version: 1, fields: { response: Type.Object({ next: NextRecommendation }) } },
];

/** The keys claimed on one level, in catalog order. */
export function extensionKeys(catalog: ExtensionCatalog, level: ExtensionLevel): string[] {
  return catalog.flatMap((entry) => Object.keys(entry.fields[level]?.properties ?? {}));
}

/** The plugin id that claims `key` on `level`, or `undefined`. */
export function extensionOwner(catalog: ExtensionCatalog, level: ExtensionLevel, key: string): string | undefined {
  return catalog.find((entry) => Object.hasOwn(entry.fields[level]?.properties ?? {}, key))?.plugin;
}

/** The core properties plus one optional property per claimed key, taken from the owner's field schema. */
export function withExtensionProperties<P extends TProperties>(
  core: P,
  catalog: ExtensionCatalog,
  level: ExtensionLevel,
): P & Record<string, TSchema> {
  const claimed: Record<string, TSchema> = {};
  for (const entry of catalog) {
    for (const [key, schema] of Object.entries(entry.fields[level]?.properties ?? {})) {
      claimed[key] = Type.Optional(schema as TSchema);
    }
  }
  return { ...core, ...claimed };
}
