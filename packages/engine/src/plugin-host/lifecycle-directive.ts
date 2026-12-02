import {
  type DeclaredEvent, isValid, type LifecyclePoint, type PluginExtension,
} from '@nodeint/migent-contracts';

import type { EventRecordBuilder } from '../lifecycle-host.js';
import { isPlainData } from '../runtime/plain-data.js';
import { isSafeOutputName } from './proposals.js';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const nonBlank = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';

const DIRECTIVES = ['proceed', 'continue', 'fail'] as const;

const COMMON_KEYS = ['directive', 'state', 'progress', 'events', 'turn_files', 'publish', 'carry'];
const VARIANT_KEYS: Readonly<Record<(typeof DIRECTIVES)[number], readonly string[]>> = {
  proceed: [],
  continue: ['prompt', 'turn_kind'],
  fail: ['reason', 'message', 'resume_prompt'],
};

/** A declaration the entry owns itself, never one inherited from `Object.prototype`. */
function declared<T>(map: Readonly<Record<string, T>> | undefined, key: unknown): T | undefined {
  return typeof key === 'string' && map !== undefined && Object.hasOwn(map, key) ? map[key] : undefined;
}

function unknownKey(item: Record<string, unknown>, allowed: readonly string[]): string | null {
  return Object.keys(item).find((key) => !allowed.includes(key)) ?? null;
}

/** How a declared event is checked: the instant it is stamped with, and the record the log would append. */
export type Stamped = {
  readonly timestamp: string;
  readonly ahead: number;
  readonly record: EventRecordBuilder | null;
};

/** What a directive's events are stamped with; the first is `first` appends on. */
export type DirectiveStamp = {
  readonly timestamp: string;
  readonly first: number;
  /** Absent when event schemas are checked later, once the log position of each event is known. */
  readonly record: EventRecordBuilder | null;
};

export function eventProblem(entry: PluginExtension, item: unknown, stamp: Stamped): string | null {
  if (!isRecord(item) || typeof item.kind !== 'string' || !isRecord(item.payload)) return 'an event needs a kind and a payload';
  const extra = unknownKey(item, ['kind', 'payload', 'summary']);
  if (extra !== null || (item.summary !== undefined && typeof item.summary !== 'string')) {
    return 'an event holds only a kind, a payload, and a summary string';
  }
  const found: DeclaredEvent | undefined = entry.events?.find((event) => event.kind === item.kind);
  if (found === undefined) return `event "${item.kind}" is not declared`;
  if (stamp.record === null) return null;
  // The record the log appends, with its envelope values, not the draft the reporter starts from.
  const record = stamp.record({
    event: item.kind, summary: item.summary ?? null, details: item.payload, timestamp: stamp.timestamp,
  }, stamp.ahead);
  return isValid(found.schema, record) ? null : `event "${item.kind}" does not match its declared schema`;
}

function nameOf(kind: 'turn_files' | 'publish', item: unknown): unknown {
  if (kind === 'publish') return item;
  return isRecord(item) ? item.name : undefined;
}

function fileProblem(entry: PluginExtension, kind: 'turn_files' | 'publish', items: unknown): string | null {
  if (!Array.isArray(items)) return `${kind} must be a list`;
  const names = entry.files?.names ?? [];
  for (const item of items) {
    const name = nameOf(kind, item);
    if (typeof name !== 'string' || !isSafeOutputName(name)) return `${kind} has an unsafe name`;
    if (!names.includes(name)) return `${kind} names "${name}", which is not a declared file`;
    if (kind === 'turn_files' && !(isRecord(item) && typeof item.content === 'string'
      && unknownKey(item, ['name', 'content']) === null)) {
      return 'a turn file holds only a name and string content';
    }
  }
  return null;
}

/** The problem with a directive's `events`, each checked at the log position it will get, or null. */
export function eventsProblem(entry: PluginExtension, events: unknown, stamp: DirectiveStamp): string | null {
  if (events === undefined) return null;
  if (!Array.isArray(events)) return 'events must be a list';
  for (const [index, item] of events.entries()) {
    const problem = eventProblem(entry, item, { ...stamp, ahead: stamp.first + index });
    if (problem !== null) return problem;
  }
  return null;
}

function carryProblem(carry: unknown): string | null {
  if (carry === undefined) return null;
  const ok = Array.isArray(carry)
    && carry.every((item) => isRecord(item) && nonBlank(item.label) && nonBlank(item.path)
      && unknownKey(item, ['label', 'path']) === null);
  return ok ? null : 'carry must be a list of label and path';
}

/** A published name must be written by the same directive or already be on disk. */
function publishProblem(directive: Record<string, unknown>, exists: (name: string) => boolean): string | null {
  if (!Array.isArray(directive.publish)) return null;
  const written = Array.isArray(directive.turn_files)
    ? directive.turn_files.flatMap((file: unknown) => (isRecord(file) && typeof file.name === 'string' ? [file.name] : []))
    : [];
  const missing = directive.publish.find((name: unknown) => typeof name === 'string' && !written.includes(name) && !exists(name));
  return missing === undefined ? null : `publish names "${String(missing)}", which the turn does not have`;
}

function extrasProblem(
  entry: PluginExtension,
  directive: Record<string, unknown>,
  context: { sample: DirectiveStamp; exists: (name: string) => boolean },
): string | null {
  const { sample } = context;
  const files = (['turn_files', 'publish'] as const)
    .map((kind) => (directive[kind] === undefined ? null : fileProblem(entry, kind, directive[kind])));
  const progress = directive.progress !== undefined && entry.progress_field === undefined
    ? 'progress needs a declared progress field' : null;
  const published = publishProblem(directive, context.exists);
  return [eventsProblem(entry, directive.events, sample), ...files, published, progress, carryProblem(directive.carry)]
    .find((problem) => problem !== null) ?? null;
}

function kindProblem(entry: PluginExtension, directive: Record<string, unknown>, point: LifecyclePoint): string | null {
  switch (directive.directive) {
    case 'proceed':
      return null;
    case 'continue':
      if (point !== 'outcome.proposed') return `continue is not allowed at ${point}`;
      if (!nonBlank(directive.prompt)) return 'continue needs a prompt';
      return declared(entry.turn_kinds, directive.turn_kind) !== undefined
        ? null : 'continue needs a declared turn_kind';
    default:
      return failProblem(entry, directive);
  }
}

function failProblem(entry: PluginExtension, directive: Record<string, unknown>): string | null {
  const { reason } = directive;
  if (reason !== null && declared(entry.reasons, reason) === undefined) {
    return 'fail needs a declared reason, or null';
  }
  if (!nonBlank(directive.message)) return 'fail needs a message';
  if (directive.resume_prompt !== undefined && typeof directive.resume_prompt !== 'string') {
    return 'resume_prompt must be a string';
  }
  return null;
}

/** The problem with a handler's return value, or null when it is a directive the entry declares. */
export function directiveProblem(
  entry: PluginExtension,
  raw: unknown,
  context: { point: LifecyclePoint; sample: DirectiveStamp; exists: (name: string) => boolean },
): string | null {
  if (!isPlainData(raw)) return 'the directive must be plain data that can be saved';
  if (!isRecord(raw) || !(DIRECTIVES as readonly unknown[]).includes(raw.directive)) {
    return 'the handler must return a proceed, continue, or fail directive';
  }
  const variant = raw.directive as (typeof DIRECTIVES)[number];
  const extra = unknownKey(raw, [...COMMON_KEYS, ...VARIANT_KEYS[variant]]);
  if (extra !== null) return `the ${variant} directive does not take "${extra}"`;
  if (variant !== 'proceed' && raw.publish !== undefined) return `the ${variant} directive does not take "publish"`;
  return kindProblem(entry, raw, context.point) ?? extrasProblem(entry, raw, context);
}
