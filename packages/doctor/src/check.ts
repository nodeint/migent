import type { ClientRegistry, ConfigOwner, PluginRegistry, PluginValidationInput, SourcePosition } from '@nodeint/migent-kernel';
import { z } from 'zod';

import type { NativeOptionFacts } from './native-options.js';

export interface Check {
  name: string;
  ok: boolean;
  items: string[];
  problems: string[];
  warnings: string[];
}

const checkSchema = z.object({
  name: z.string(),
  ok: z.boolean(),
  items: z.array(z.string()),
  problems: z.array(z.string()),
  warnings: z.array(z.string()),
});

export interface ModelEffortCheck {
  problem?: string;
  warning?: string;
}

/** The extension catalog type kernel's enforced-extension check takes. */
export type EnforcedCatalog = NonNullable<NonNullable<PluginValidationInput['enforce']>['catalog']>;

export interface DiagnoseOptions {
  /** What the clients' help says about their options. Absent: no help-based option diagnostics. */
  nativeOptionFacts?: NativeOptionFacts;
  clients: ClientRegistry;
  /** The static plugin registry, injected by cli. Absent means none registered. */
  plugins?: PluginRegistry;
  /** The extension catalog whose `enforced` entries the workflow checks apply. Defaults to the static one. */
  extensions?: EnforcedCatalog;
  which?: (command: string) => string | null;
  modelEffortChecks?: Readonly<Record<string, ModelEffortCheck>>;
}

/**
 * One finding, with enough structure to be de-duplicated and attributed without reading its text.
 * `message` is the text users see today; the rest is internal until the public schema is fixed.
 */
export interface Diagnostic {
  severity: 'error' | 'warning';
  /** Stable rule id. Kernel rules keep the code they were thrown with. */
  code: string;
  message: string;
  /** Field path in the effective config, when the finding belongs to one. */
  path?: readonly (string | number)[];
  /** The underlying reason, for findings whose message adds a label (e.g. client option errors). */
  detail?: string;
  /** Which layer supplies the offending node, derived from the merge. */
  source?: { layer: ConfigOwner } | { workflow: string };
  /** One-based start and exclusive end of the offending node. */
  position?: SourcePosition;
}

/** Identity of a finding independent of its wording: the rule and where it applies. */
export function diagnosticKey(diagnostic: Pick<Diagnostic, 'code' | 'path' | 'message'>): string {
  return `${diagnostic.code}|${diagnostic.path === undefined ? '' : JSON.stringify(diagnostic.path)}|${diagnostic.message}`;
}

/**
 * What two findings must share to be the same root cause: the rule and the path when there is one,
 * otherwise the text.
 */
export function identityKey(diagnostic: Pick<Diagnostic, 'code' | 'path' | 'message'>): string {
  return diagnostic.path === undefined
    ? `text|${diagnostic.message}`
    : `${diagnostic.code}|${JSON.stringify(diagnostic.path)}`;
}

/** Collects findings in order and drops exact repeats. */
export class DiagnosticList {
  public readonly items: Diagnostic[] = [];
  private readonly seen = new Set<string>();

  public add(diagnostic: Diagnostic): void {
    const key = `${diagnostic.severity}|${diagnosticKey(diagnostic)}`;
    if (this.seen.has(key)) return;
    this.seen.add(key);
    this.items.push(diagnostic);
  }

  /** Adds an error, first dropping any error already reported at the same path: one root cause, one error. */
  public replaceErrorAt(diagnostic: Diagnostic & { path: readonly (string | number)[] }): void {
    const where = diagnostic.path.join('.');
    for (let index = this.items.length - 1; index >= 0; index -= 1) {
      const item = this.items[index];
      if (item?.severity === 'error' && item.path?.join('.') === where) this.items.splice(index, 1);
    }
    this.add(diagnostic);
  }

  public get errors(): Diagnostic[] {
    return this.items.filter((item) => item.severity === 'error');
  }

  public get warnings(): Diagnostic[] {
    return this.items.filter((item) => item.severity === 'warning');
  }
}

export function passed(name: string, items: readonly string[], warnings: readonly string[] = []): Check {
  return checkSchema.parse({ name, ok: true, items: [...items], problems: [], warnings: [...warnings] });
}

export function failed(
  name: string,
  problems: readonly string[],
  extra: { items?: readonly string[]; warnings?: readonly string[] } = {},
): Check {
  const { items = [], warnings = [] } = extra;
  return checkSchema.parse({
    name,
    ok: false,
    items: [...items],
    problems: [...problems],
    warnings: [...warnings],
  });
}

export function makeCheck(name: string, parts: { items: string[]; problems: string[]; warnings: string[] }): Check {
  const { items, problems, warnings } = parts;
  return { name, ok: problems.length === 0, items, problems, warnings };
}

/** Appends `message` unless the list already has it. */
export function addUnique(list: string[], message: string): void {
  if (!list.includes(message)) list.push(message);
}
