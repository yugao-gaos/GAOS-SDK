import type {
  ExperienceReasoningProvider,
  ExperienceReasoningRequest,
} from './experience-providers.js';
import { fnv1a } from './engine/random.js';
import {
  finalizeNarration,
  type NarrationAttempt,
  type NarrationAttemptOutcome,
  type NarrationStage,
} from './narration.js';

/**
 * Ambient lines: short remarks a non-player speaker makes, generated in
 * batches ahead of time, stored, and served so that each player only meets
 * lines they have not seen. Prompts, personas, wording, and what a grant
 * means stay with the product; the seen record lives in the product too.
 */

/** One ingredient a line can be built from. */
export interface AmbientTag {
  /** Unique within its pool. */
  id: string;
  /** Product grouping, for example a topic or a mood. Never read by the SDK. */
  kind?: string;
  /** Product text handed to the prompt through `request(tags)`. */
  text: string;
  /** Relative draw weight. Defaults to 1; 0 never draws. */
  weight?: number;
  /**
   * Opaque id the product gives the player when a line built from this tag
   * is served. The SDK copies it and never interprets it.
   */
  grant?: string;
}

export interface AmbientTagDrawOptions {
  /** Most tags to draw. Fewer are returned when the eligible pool runs out. */
  count: number;
  /** Uniform source in `[0, 1)`. The same source gives the same draw. */
  random: () => number;
  /** Tags for which this returns false are never drawn. */
  eligible?(tag: AmbientTag): boolean;
  /** Most drawn tags that carry `grant`. Defaults to 1. */
  maxGranting?: number;
  /** Extra weight added to a tag's own weight, zero or more. */
  prefer?(tag: AmbientTag): number;
}

/** A line ready to serve. */
export interface AmbientLine {
  /** Stable hash of `speakerId` and `text`; the same words get the same id in every scope. */
  id: string;
  speakerId: string;
  /** Product key the line was generated for, for example a world and a day. */
  scope: string;
  text: string;
  /** Ids of the drawn tags the line was built from, in draw order. */
  tagIds: string[];
  /** `grant` values of those tags, in draw order, without duplicates. Never taken from model text. */
  grants: string[];
  source: 'reasoning' | 'fallback';
  /** Reasoning provider that wrote the line. */
  providerId?: string;
  /** Milliseconds since the epoch, from `now()`. */
  createdAt: number;
}

export interface AmbientLineOptions {
  speakerId: string;
  scope: string;
  /** Tags already drawn for this line, usually by `drawAmbientTags()`. */
  tags: readonly AmbientTag[];
  /** Product-written prompt for these tags. */
  request: ExperienceReasoningRequest;
  /** Tried in order. */
  reasoning: readonly ExperienceReasoningProvider[];
  /**
   * Extract the line from model text, for example from JSON. Return
   * undefined to reject the answer. Defaults to the trimmed text.
   */
  parse?(text: string): string | undefined;
  /** Longest accepted line, in UTF-16 units. Defaults to 240. */
  maxLength?: number;
  /** Lines the new one must not repeat. */
  previous?: readonly string[];
  /** `ambientOverlap()` at or above this counts as a repeat. Defaults to 0.6. */
  repeatThreshold?: number;
  /** Product validation, applied to the parsed line. */
  accept?(line: string): boolean;
  /** Product-written line used when no provider serves. It must also fit and not repeat. */
  fallbackLine?: string;
  /** Deadline for each reasoning provider. */
  providerTimeoutMs?: number;
  /** Aborting rejects with the signal's reason. */
  signal?: AbortSignal;
  /** Clock for `createdAt`. Defaults to `Date.now()`. */
  now?(): number;
}

export type AmbientLineResult =
  | { ok: true; line: AmbientLine; attempts: readonly NarrationAttempt[] }
  | { ok: false; attempts: readonly NarrationAttempt[] };

/** Product-supplied storage for generated lines. */
export interface AmbientLineStore {
  put(line: AmbientLine): void | Promise<void>;
  /** Lines for one speaker, in every scope when `scope` is omitted. */
  list(speakerId: string, scope?: string): readonly AmbientLine[] | Promise<readonly AmbientLine[]>;
}

/** What to generate for one speaker in a batch. */
export interface AmbientSpeakerPlan {
  speakerId: string;
  pool: readonly AmbientTag[];
  /** New lines to add in this batch. */
  count: number;
  /** Tags drawn for each line. */
  tagsPerLine: number;
  eligible?(tag: AmbientTag): boolean;
  prefer?(tag: AmbientTag): number;
  /** Defaults to 1. */
  maxGranting?: number;
  /** Product-written prompt for one line's tags. */
  request(tags: readonly AmbientTag[]): ExperienceReasoningRequest;
  fallbackLine?: string;
  accept?(line: string): boolean;
}

export interface AmbientBatchOptions {
  speakers: readonly AmbientSpeakerPlan[];
  scope: string;
  reasoning: readonly ExperienceReasoningProvider[];
  store: AmbientLineStore;
  /** Used for every tag draw, in plan order, before any provider is called. */
  random: () => number;
  parse?(text: string): string | undefined;
  /** Defaults to 240. */
  maxLength?: number;
  /** Defaults to 0.6. */
  repeatThreshold?: number;
  providerTimeoutMs?: number;
  signal?: AbortSignal;
  /** Speakers generated at the same time. Defaults to 2. */
  concurrency?: number;
  now?(): number;
}

/** One step of a batch, tagged with its speaker. Contains no line text. */
export interface AmbientBatchAttempt {
  speakerId: string;
  stage: NarrationStage | 'draw' | 'request' | 'store';
  providerId?: string;
  outcome: NarrationAttemptOutcome;
  detail?: string;
}

export interface AmbientBatchResult {
  /** Lines written by a reasoning provider and stored. */
  generated: number;
  /** Lines that used the speaker's fallback line and were stored. */
  fallbacks: number;
  /** Lines that could not be produced or stored. */
  failed: number;
  attempts: readonly AmbientBatchAttempt[];
}

export interface AmbientPickOptions {
  /** The product's seen record for this player. */
  hasSeen(lineId: string): boolean;
  /** Uniform source in `[0, 1)`. */
  random: () => number;
  /** Prefer lines from this scope, then the newest other scope. */
  scope?: string;
}

const DEFAULT_MAX_LENGTH = 240;
const DEFAULT_REPEAT_THRESHOLD = 0.6;

function nonEmpty(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

function count(value: number | undefined, label: string): void {
  if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
    throw new RangeError(`${label} must be a non-negative integer`);
  }
}

function positiveInteger(value: number | undefined, label: string): void {
  if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) {
    throw new RangeError(`${label} must be a positive integer`);
  }
}

function threshold(value: number | undefined): void {
  if (value !== undefined && (!Number.isFinite(value) || value <= 0 || value > 1)) {
    throw new RangeError('ambient repeatThreshold must be greater than 0 and at most 1');
  }
}

function fn(value: unknown, label: string): void {
  if (typeof value !== 'function') throw new TypeError(`${label} must be a function`);
}

function draw(random: () => number): number {
  const value = random();
  if (typeof value !== 'number' || !(value >= 0 && value < 1)) {
    throw new RangeError('ambient random() must return a number in [0, 1)');
  }
  return value;
}

function errorDetail(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return typeof error === 'string' && error ? error : 'unknown error';
}

function validateTags(tags: readonly AmbientTag[], label: string): void {
  if (!Array.isArray(tags)) throw new TypeError(`${label} must be an array`);
  const ids = new Set<string>();
  for (const tag of tags) {
    if (typeof tag !== 'object' || tag === null) throw new TypeError(`${label} entries must be objects`);
    nonEmpty(tag.id, 'ambient tag id');
    if (ids.has(tag.id)) throw new TypeError(`ambient tag id ${tag.id} is repeated`);
    ids.add(tag.id);
    if (typeof tag.text !== 'string') throw new TypeError('ambient tag text must be a string');
    if (tag.kind !== undefined && typeof tag.kind !== 'string') {
      throw new TypeError('ambient tag kind must be a string');
    }
    if (tag.grant !== undefined) nonEmpty(tag.grant, 'ambient tag grant');
    if (tag.weight !== undefined && (!Number.isFinite(tag.weight) || tag.weight < 0)) {
      throw new RangeError('ambient tag weight must be a finite number of zero or more');
    }
  }
}

/**
 * Weighted draw without replacement. Each pick walks the eligible tags in
 * pool order, so the same pool, options, and `random` sequence give the same
 * tags in the same order. At most `maxGranting` drawn tags carry `grant`.
 */
export function drawAmbientTags(pool: readonly AmbientTag[], options: AmbientTagDrawOptions): AmbientTag[] {
  validateTags(pool, 'ambient tag pool');
  count(options.count, 'ambient draw count');
  if (options.count === undefined) throw new RangeError('ambient draw count is required');
  count(options.maxGranting, 'ambient maxGranting');
  fn(options.random, 'ambient random');
  const maxGranting = options.maxGranting ?? 1;
  const candidates: { tag: AmbientTag; weight: number }[] = [];
  for (const tag of pool) {
    if (options.eligible !== undefined && !options.eligible(tag)) continue;
    const extra = options.prefer?.(tag) ?? 0;
    if (!Number.isFinite(extra) || extra < 0) {
      throw new RangeError('ambient prefer() must return a finite number of zero or more');
    }
    const weight = (tag.weight ?? 1) + extra;
    if (weight > 0) candidates.push({ tag, weight });
  }
  const drawn: AmbientTag[] = [];
  let granting = 0;
  while (drawn.length < options.count) {
    const open = granting >= maxGranting
      ? candidates.filter((candidate) => candidate.tag.grant === undefined)
      : candidates;
    if (open.length === 0) break;
    const total = open.reduce((sum, candidate) => sum + candidate.weight, 0);
    const target = draw(options.random) * total;
    let cumulative = 0;
    let picked = open[open.length - 1] as { tag: AmbientTag; weight: number };
    for (const candidate of open) {
      cumulative += candidate.weight;
      if (target < cumulative) {
        picked = candidate;
        break;
      }
    }
    candidates.splice(candidates.indexOf(picked), 1);
    drawn.push(picked.tag);
    if (picked.tag.grant !== undefined) granting += 1;
  }
  return drawn;
}

function words(text: string): Set<string> {
  return new Set(text.normalize('NFKC').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean));
}

/**
 * Word-overlap similarity in `[0, 1]`: shared words over all distinct words
 * (Jaccard), ignoring case and punctuation. 0 when either text has no words.
 */
export function ambientOverlap(a: string, b: string): number {
  const left = words(a);
  const right = words(b);
  if (left.size === 0 || right.size === 0) return 0;
  let shared = 0;
  for (const word of left) if (right.has(word)) shared += 1;
  return shared / (left.size + right.size - shared);
}

/** True when `text` overlaps any previous line at or above `threshold`. */
export function isRepeatedLine(
  text: string,
  previous: readonly string[],
  threshold = DEFAULT_REPEAT_THRESHOLD,
): boolean {
  if (!Number.isFinite(threshold) || threshold <= 0 || threshold > 1) {
    throw new RangeError('ambient repeat threshold must be greater than 0 and at most 1');
  }
  return previous.some((line) => ambientOverlap(text, line) >= threshold);
}

/** Stable id for a speaker's line: two 32-bit FNV-1a hashes of the speaker and the text. */
export function ambientLineId(speakerId: string, text: string): string {
  const key = JSON.stringify(['gaos.ambient-line.v1', speakerId, text]);
  const hex = (value: number) => value.toString(16).padStart(8, '0');
  return `al-${hex(fnv1a(key))}${hex(fnv1a(`${key}#`))}`;
}

class LineRejected extends Error {}

/**
 * Generate one line: each reasoning provider in order through
 * `finalizeNarration()`, then the product's fallback line. An answer is
 * accepted when `parse` yields a line that fits `maxLength`, does not repeat
 * `previous`, and passes `accept`. Grants come from `tags`, never from text.
 */
export async function generateAmbientLine(options: AmbientLineOptions): Promise<AmbientLineResult> {
  nonEmpty(options.speakerId, 'ambient speakerId');
  if (typeof options.scope !== 'string') throw new TypeError('ambient scope must be a string');
  validateTags(options.tags, 'ambient tags');
  positiveInteger(options.maxLength, 'ambient maxLength');
  threshold(options.repeatThreshold);
  const maxLength = options.maxLength ?? DEFAULT_MAX_LENGTH;
  const repeatThreshold = options.repeatThreshold ?? DEFAULT_REPEAT_THRESHOLD;
  const previous = options.previous ?? [];
  const now = options.now ?? Date.now;

  const check = (line: string): string | undefined => {
    if (!line) return 'empty line';
    if (line.length > maxLength) return 'too long';
    if (isRepeatedLine(line, previous, repeatThreshold)) return 'repeated line';
    return undefined;
  };

  let parsed = '';
  const finalized = await finalizeNarration({
    reasoning: options.reasoning,
    request: options.request,
    maxLength: Number.MAX_SAFE_INTEGER,
    ...(options.providerTimeoutMs === undefined ? {} : { providerTimeoutMs: options.providerTimeoutMs }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    accept(text) {
      const raw = options.parse === undefined ? text : options.parse(text);
      if (typeof raw !== 'string') throw new LineRejected('parse failed');
      const line = raw.trim();
      const problem = check(line);
      if (problem !== undefined) throw new LineRejected(problem);
      if (options.accept !== undefined && !options.accept(line)) return false;
      parsed = line;
      return true;
    },
  });
  const attempts: NarrationAttempt[] = [...finalized.attempts];

  const build = (text: string, source: AmbientLine['source'], providerId?: string): AmbientLineResult => {
    const grants: string[] = [];
    for (const tag of options.tags) {
      if (tag.grant !== undefined && !grants.includes(tag.grant)) grants.push(tag.grant);
    }
    return {
      ok: true,
      line: {
        id: ambientLineId(options.speakerId, text),
        speakerId: options.speakerId,
        scope: options.scope,
        text,
        tagIds: options.tags.map((tag) => tag.id),
        grants,
        source,
        ...(providerId === undefined ? {} : { providerId }),
        createdAt: now(),
      },
      attempts: Object.freeze(attempts),
    };
  };

  if (finalized.ok && finalized.narration.source.stage === 'reasoning') {
    return build(parsed, 'reasoning', finalized.narration.source.providerId);
  }
  if (options.fallbackLine !== undefined) {
    options.signal?.throwIfAborted();
    const line = typeof options.fallbackLine === 'string' ? options.fallbackLine.trim() : '';
    const problem = line ? check(line) : undefined;
    if (!line) {
      attempts.push({ stage: 'fallback', outcome: 'empty' });
    } else if (problem !== undefined) {
      attempts.push({ stage: 'fallback', outcome: 'rejected', detail: problem });
    } else {
      attempts.push({ stage: 'fallback', outcome: 'served' });
      return build(line, 'fallback');
    }
  }
  return { ok: false, attempts: Object.freeze(attempts) };
}

/** In-memory store keyed by line id. For tests and single processes. */
export class MemoryAmbientLineStore implements AmbientLineStore {
  readonly #lines = new Map<string, AmbientLine>();

  get size(): number {
    return this.#lines.size;
  }

  put(line: AmbientLine): void {
    this.#lines.delete(line.id);
    this.#lines.set(line.id, { ...line, tagIds: [...line.tagIds], grants: [...line.grants] });
  }

  list(speakerId: string, scope?: string): AmbientLine[] {
    const lines: AmbientLine[] = [];
    for (const line of this.#lines.values()) {
      if (line.speakerId !== speakerId || (scope !== undefined && line.scope !== scope)) continue;
      lines.push({ ...line, tagIds: [...line.tagIds], grants: [...line.grants] });
    }
    return lines;
  }
}

/**
 * Generate and store lines for several speakers. Tags for every line are
 * drawn first, in plan order, so the draw does not depend on provider timing.
 * Each speaker's lines are made one after another and avoid repeating that
 * speaker's stored lines and each other. One speaker failing never stops
 * the others. Aborting `signal` rejects with its reason.
 */
export async function pregenerateAmbientLines(options: AmbientBatchOptions): Promise<AmbientBatchResult> {
  if (!Array.isArray(options.speakers)) throw new TypeError('ambient speakers must be an array');
  if (typeof options.scope !== 'string') throw new TypeError('ambient scope must be a string');
  fn(options.random, 'ambient random');
  if (typeof options.store !== 'object' || options.store === null) {
    throw new TypeError('ambient store is required');
  }
  positiveInteger(options.concurrency, 'ambient concurrency');
  positiveInteger(options.maxLength, 'ambient maxLength');
  threshold(options.repeatThreshold);
  const speakerIds = new Set<string>();
  for (const plan of options.speakers) {
    nonEmpty(plan.speakerId, 'ambient speakerId');
    if (speakerIds.has(plan.speakerId)) throw new TypeError(`ambient speaker ${plan.speakerId} is repeated`);
    speakerIds.add(plan.speakerId);
    validateTags(plan.pool, 'ambient tag pool');
    count(plan.count, 'ambient speaker count');
    count(plan.tagsPerLine, 'ambient tagsPerLine');
    count(plan.maxGranting, 'ambient maxGranting');
    fn(plan.request, 'ambient speaker request');
  }
  options.signal?.throwIfAborted();

  const attempts: AmbientBatchAttempt[] = [];
  let generated = 0;
  let fallbacks = 0;
  let failed = 0;

  const draws = options.speakers.map((plan) => {
    try {
      const lines: AmbientTag[][] = [];
      for (let index = 0; index < plan.count; index += 1) {
        lines.push(drawAmbientTags(plan.pool, {
          count: plan.tagsPerLine,
          random: options.random,
          ...(plan.eligible === undefined ? {} : { eligible: plan.eligible }),
          ...(plan.prefer === undefined ? {} : { prefer: plan.prefer }),
          ...(plan.maxGranting === undefined ? {} : { maxGranting: plan.maxGranting }),
        }));
      }
      return lines;
    } catch (error) {
      return error instanceof Error ? error : new Error(errorDetail(error));
    }
  });

  const runSpeaker = async (plan: AmbientSpeakerPlan, drawn: AmbientTag[][] | Error): Promise<void> => {
    const record = (attempt: Omit<AmbientBatchAttempt, 'speakerId'>) => {
      attempts.push({ speakerId: plan.speakerId, ...attempt });
    };
    if (drawn instanceof Error) {
      record({ stage: 'draw', outcome: 'failed', detail: errorDetail(drawn) });
      failed += plan.count;
      return;
    }
    let previous: string[];
    try {
      const stored = await options.store.list(plan.speakerId);
      previous = stored.map((line) => line.text);
    } catch (error) {
      options.signal?.throwIfAborted();
      record({ stage: 'store', outcome: 'failed', detail: errorDetail(error) });
      failed += plan.count;
      return;
    }
    for (const tags of drawn) {
      options.signal?.throwIfAborted();
      let request: ExperienceReasoningRequest;
      try {
        request = plan.request(tags);
      } catch (error) {
        record({ stage: 'request', outcome: 'failed', detail: errorDetail(error) });
        failed += 1;
        continue;
      }
      let result: AmbientLineResult;
      try {
        result = await generateAmbientLine({
          speakerId: plan.speakerId,
          scope: options.scope,
          tags,
          request,
          reasoning: options.reasoning,
          previous,
          ...(options.parse === undefined ? {} : { parse: options.parse }),
          ...(options.maxLength === undefined ? {} : { maxLength: options.maxLength }),
          ...(options.repeatThreshold === undefined ? {} : { repeatThreshold: options.repeatThreshold }),
          ...(plan.accept === undefined ? {} : { accept: plan.accept }),
          ...(plan.fallbackLine === undefined ? {} : { fallbackLine: plan.fallbackLine }),
          ...(options.providerTimeoutMs === undefined ? {} : { providerTimeoutMs: options.providerTimeoutMs }),
          ...(options.signal === undefined ? {} : { signal: options.signal }),
          ...(options.now === undefined ? {} : { now: options.now }),
        });
      } catch (error) {
        options.signal?.throwIfAborted();
        record({ stage: 'request', outcome: 'failed', detail: errorDetail(error) });
        failed += 1;
        continue;
      }
      for (const attempt of result.attempts) record(attempt);
      if (!result.ok) {
        failed += 1;
        continue;
      }
      try {
        await options.store.put(result.line);
      } catch (error) {
        options.signal?.throwIfAborted();
        record({ stage: 'store', outcome: 'failed', detail: errorDetail(error) });
        failed += 1;
        continue;
      }
      record({ stage: 'store', outcome: 'stored' });
      previous.push(result.line.text);
      if (result.line.source === 'reasoning') generated += 1;
      else fallbacks += 1;
    }
  };

  let next = 0;
  const workers = Array.from(
    { length: Math.min(options.concurrency ?? 2, options.speakers.length) },
    async () => {
      while (next < options.speakers.length) {
        const index = next;
        next += 1;
        await runSpeaker(options.speakers[index] as AmbientSpeakerPlan, draws[index] as AmbientTag[][] | Error);
      }
    },
  );
  await Promise.all(workers);
  return { generated, fallbacks, failed, attempts: Object.freeze(attempts) };
}

function pick(lines: readonly AmbientLine[], random: () => number): AmbientLine {
  return lines[Math.floor(draw(random) * lines.length)] as AmbientLine;
}

/**
 * Pick a line the player has not seen. With `scope`, unseen lines in that
 * scope come first, then the scope of the newest other unseen line. Returns
 * undefined when every line was seen; the product then uses its own line.
 */
export function pickUnseenAmbientLine(
  lines: readonly AmbientLine[],
  options: AmbientPickOptions,
): AmbientLine | undefined {
  if (!Array.isArray(lines)) throw new TypeError('ambient lines must be an array');
  fn(options.hasSeen, 'ambient hasSeen');
  fn(options.random, 'ambient random');
  const ids = new Set<string>();
  const unseen: AmbientLine[] = [];
  for (const line of lines) {
    if (ids.has(line.id)) continue;
    ids.add(line.id);
    if (!options.hasSeen(line.id)) unseen.push(line);
  }
  if (unseen.length === 0) return undefined;
  if (options.scope === undefined) return pick(unseen, options.random);
  const inScope = unseen.filter((line) => line.scope === options.scope);
  if (inScope.length > 0) return pick(inScope, options.random);
  let newest = unseen[0] as AmbientLine;
  for (const line of unseen) if (line.createdAt > newest.createdAt) newest = line;
  return pick(unseen.filter((line) => line.scope === newest.scope), options.random);
}
