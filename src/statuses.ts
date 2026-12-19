import { resolveLatchedTriggers } from './engine/triggers.js';

/**
 * Statuses: one model for timed effects, stacking keywords and persistent
 * facts.
 *
 * A status is anything a holder can have: a short-lived buff that wears off at
 * the end of a round, a counter that is spent one use at a time, or a permanent
 * badge on a player profile. The SDK keeps the bookkeeping (who granted what,
 * how strong, for how long, how grants stack and expire) and answers queries
 * about it. The product decides what each status means: how much armor a
 * strength of 2 is worth, which hazard an immunity prevents, which line of
 * dialogue a badge unlocks.
 *
 * Every operation is a pure function over plain JSON grants, so a product can
 * keep them in match state and replay them, or store them in a database.
 */

/** How several grants of one status combine into one value. */
export type StatusStack = 'max' | 'sum' | 'refresh' | 'unique';

/** One authored status. */
export interface StatusDefinition {
  id: string;
  /**
   * Product-named clock that counts finite durations down, for example
   * `'round'`, `'use'` or `'phase'`. Grants only expire when the product ticks
   * this clock. Omit it for statuses that never count down by themselves.
   */
  clock?: string;
  /**
   * `max` keeps independent grants and reads the strongest (default).
   * `sum` adds grants together up to `cap`.
   * `refresh` replaces an earlier grant from the same source; the newest grant
   * is the value. `unique` keeps the first grant and ignores later ones.
   */
  stack?: StatusStack;
  /** Upper bound on the combined strength. */
  cap?: number;
  /** Other statuses that also count as this one (with strength 1) while active. */
  impliedBy?: readonly string[];
  /** At most one status of a group is held at a time; a new grant displaces the rest. */
  exclusiveGroup?: string;
  /** Values used by {@link StatusCatalog.make} when a grant leaves them out. */
  defaults?: { duration?: number | null; strength?: number };
  /** Product-named kind of holder, for example `'unit'`, `'player'` or `'world'`. */
  scope?: string;
  /** Whether this status may appear in conditions on printed or offline content. */
  printable?: boolean;
  /** Display and rules text for catalogs and printed glossaries. */
  label?: string;
  icon?: string;
  rulesText?: string;
}

/**
 * One grant of a status. `duration` null lasts until removed. A finite
 * duration counts down on the definition's clock and the grant expires when it
 * would reach zero. `strength` is the magnitude: armor points, stacks, uses.
 */
export interface StatusGrant {
  id: string;
  source: string;
  duration: number | null;
  strength: number;
}

/** What an operation changed, in the order it happened. */
export type StatusEvent =
  | { type: 'granted'; grant: StatusGrant }
  | { type: 'refreshed'; previous: StatusGrant; grant: StatusGrant }
  | { type: 'capped'; grant: StatusGrant; requested: number }
  | { type: 'rejected'; grant: StatusGrant; reason: 'non-positive' | 'at-cap' | 'duplicate' }
  | { type: 'displaced'; grant: StatusGrant; by: string }
  | { type: 'spent'; grant: StatusGrant; amount: number }
  | { type: 'expired'; grant: StatusGrant }
  | { type: 'removed'; grant: StatusGrant };

/** New grant list after an operation, plus the events it produced. */
export interface StatusUpdate {
  grants: StatusGrant[];
  events: StatusEvent[];
}

const STACKS: readonly StatusStack[] = ['max', 'sum', 'refresh', 'unique'];

function nonEmpty(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

function validateDefinition(definition: StatusDefinition): void {
  if (!definition || typeof definition !== 'object') {
    throw new TypeError('status definition must be an object');
  }
  nonEmpty(definition.id, 'status id');
  if (definition.clock !== undefined) nonEmpty(definition.clock, `status ${definition.id} clock`);
  if (definition.stack !== undefined && !STACKS.includes(definition.stack)) {
    throw new TypeError(`status ${definition.id} stack is invalid`);
  }
  if (definition.cap !== undefined && !(Number.isFinite(definition.cap) && definition.cap >= 0)) {
    throw new RangeError(`status ${definition.id} cap must be a non-negative number`);
  }
  if (definition.exclusiveGroup !== undefined) {
    nonEmpty(definition.exclusiveGroup, `status ${definition.id} exclusiveGroup`);
  }
  for (const implied of definition.impliedBy ?? []) nonEmpty(implied, `status ${definition.id} impliedBy`);
}

function copy(grant: StatusGrant): StatusGrant {
  return { id: grant.id, source: grant.source, duration: grant.duration, strength: grant.strength };
}

/**
 * Registered status definitions and the operations over grants of them.
 * Registration order is the stable order used by catalogs and queries.
 */
export class StatusCatalog {
  private readonly definitions = new Map<string, { definition: StatusDefinition; order: number }>();

  constructor(definitions: readonly StatusDefinition[] = []) {
    for (const definition of definitions) this.register(definition);
  }

  register(definition: StatusDefinition): void {
    validateDefinition(definition);
    if (this.definitions.has(definition.id)) {
      throw new Error(`status already registered: ${definition.id}`);
    }
    this.definitions.set(definition.id, { definition: { ...definition }, order: this.definitions.size });
  }

  get(id: string): StatusDefinition | undefined {
    return this.definitions.get(id)?.definition;
  }

  require(id: string): StatusDefinition {
    const definition = this.get(id);
    if (!definition) throw new RangeError(`unknown status: ${id}`);
    return definition;
  }

  order(id: string): number {
    const entry = this.definitions.get(id);
    if (!entry) throw new RangeError(`unknown status: ${id}`);
    return entry.order;
  }

  /** Definitions in registration order, for glossaries and rules sheets. */
  list(): readonly StatusDefinition[] {
    return [...this.definitions.values()].map(({ definition }) => definition);
  }

  /** Build a grant, filling duration and strength from the definition's defaults. */
  make(id: string, source: string, duration?: number | null, strength?: number): StatusGrant {
    const definition = this.require(id);
    nonEmpty(source, 'status source');
    return {
      id,
      source,
      duration: duration !== undefined ? duration : definition.defaults?.duration ?? null,
      strength: strength ?? definition.defaults?.strength ?? 1,
    };
  }

  private check(grant: StatusGrant): StatusDefinition {
    if (!grant || typeof grant !== 'object') throw new TypeError('status grant must be an object');
    const definition = this.require(grant.id);
    nonEmpty(grant.source, `status ${grant.id} source`);
    if (!Number.isFinite(grant.strength)) {
      throw new RangeError(`status ${grant.id} strength must be finite`);
    }
    if (grant.duration !== null && !Number.isSafeInteger(grant.duration)) {
      throw new RangeError(`status ${grant.id} duration must be null or an integer`);
    }
    return definition;
  }

  private checkAll(grants: readonly StatusGrant[]): void {
    if (!Array.isArray(grants)) throw new TypeError('status grants must be an array');
    for (const grant of grants) this.check(grant);
  }

  /**
   * Add a grant. Grants with a strength or finite duration of zero or less are
   * rejected. `refresh` replaces the same source's earlier grant; `sum` is
   * trimmed to the cap; `unique` ignores a second grant; an exclusive group
   * displaces other members.
   */
  grant(grants: readonly StatusGrant[], incoming: StatusGrant): StatusUpdate {
    this.checkAll(grants);
    const definition = this.check(incoming);
    const entry = copy(incoming);
    const events: StatusEvent[] = [];
    if (entry.strength <= 0 || (entry.duration !== null && entry.duration <= 0)) {
      return { grants: grants.map(copy), events: [{ type: 'rejected', grant: entry, reason: 'non-positive' }] };
    }
    const stack = definition.stack ?? 'max';
    if (stack === 'unique' && grants.some((held) => held.id === entry.id)) {
      return { grants: grants.map(copy), events: [{ type: 'rejected', grant: entry, reason: 'duplicate' }] };
    }
    let next: StatusGrant[] = [];
    for (const held of grants) {
      const other = held.id === entry.id ? undefined : this.require(held.id);
      if (definition.exclusiveGroup !== undefined && other?.exclusiveGroup === definition.exclusiveGroup) {
        events.push({ type: 'displaced', grant: copy(held), by: entry.id });
        continue;
      }
      if (stack === 'refresh' && held.id === entry.id && held.source === entry.source) {
        events.push({ type: 'refreshed', previous: copy(held), grant: entry });
        continue;
      }
      next.push(copy(held));
    }
    if (stack === 'sum' && definition.cap !== undefined) {
      const room = definition.cap - this.strength(next, entry.id);
      if (room <= 0) {
        return { grants: grants.map(copy), events: [{ type: 'rejected', grant: entry, reason: 'at-cap' }] };
      }
      if (entry.strength > room) {
        events.push({ type: 'capped', grant: { ...entry, strength: room }, requested: entry.strength });
        entry.strength = room;
      }
    }
    next = [...next, entry];
    if (!events.some((event) => event.type === 'refreshed')) events.push({ type: 'granted', grant: entry });
    return { grants: next, events };
  }

  /** Spend strength from the oldest grants first. */
  spend(grants: readonly StatusGrant[], id: string, amount: number): StatusUpdate {
    this.checkAll(grants);
    this.require(id);
    if (!Number.isFinite(amount)) throw new RangeError('spend amount must be finite');
    let left = amount;
    const events: StatusEvent[] = [];
    const next: StatusGrant[] = [];
    for (const held of grants) {
      if (held.id !== id || left <= 0) {
        next.push(copy(held));
        continue;
      }
      const spent = Math.min(left, held.strength);
      left -= spent;
      events.push({ type: 'spent', grant: copy(held), amount: spent });
      if (spent < held.strength) next.push({ ...copy(held), strength: held.strength - spent });
      else events.push({ type: 'expired', grant: copy(held) });
    }
    return { grants: next, events };
  }

  /** Remove every grant of a status, or only the ones from one source. */
  remove(grants: readonly StatusGrant[], id: string, source?: string): StatusUpdate {
    this.checkAll(grants);
    this.require(id);
    const events: StatusEvent[] = [];
    const next: StatusGrant[] = [];
    for (const held of grants) {
      if (held.id === id && (source === undefined || held.source === source)) {
        events.push({ type: 'removed', grant: copy(held) });
      } else {
        next.push(copy(held));
      }
    }
    return { grants: next, events };
  }

  /**
   * Advance one clock by one step. Finite grants of statuses on that clock (and
   * of `id`, when given) count down; a grant at 1 expires. Grants without a
   * duration and grants on other clocks are untouched.
   */
  tick(grants: readonly StatusGrant[], clock: string, id?: string): StatusUpdate {
    this.checkAll(grants);
    nonEmpty(clock, 'clock');
    const events: StatusEvent[] = [];
    const next: StatusGrant[] = [];
    for (const held of grants) {
      const definition = this.require(held.id);
      if (held.duration === null || definition.clock !== clock || (id !== undefined && held.id !== id)) {
        next.push(copy(held));
      } else if (held.duration > 1) {
        next.push({ ...copy(held), duration: held.duration - 1 });
      } else {
        events.push({ type: 'expired', grant: copy(held) });
      }
    }
    return { grants: next, events };
  }

  /**
   * Combined strength of a status: the strongest grant (`max`), the capped
   * total (`sum`), or the newest grant (`refresh`, `unique`). A status listed
   * in `impliedBy` counts as strength 1. Zero when nothing is active.
   */
  strength(grants: readonly StatusGrant[], id: string): number {
    const definition = this.require(id);
    const stack = definition.stack ?? 'max';
    const implied = definition.impliedBy ?? [];
    let value = 0;
    for (const held of grants) {
      if (held.duration === 0) continue;
      if (held.id === id) {
        value = stack === 'sum' ? value + held.strength
          : stack === 'refresh' ? held.strength
            : stack === 'unique' ? (value || held.strength)
              : Math.max(value, held.strength);
      } else if (implied.includes(held.id)) {
        value = Math.max(value, 1);
      }
    }
    return Math.min(value, definition.cap ?? Infinity);
  }

  has(grants: readonly StatusGrant[], id: string, minimum = 1): boolean {
    return this.strength(grants, id) >= minimum;
  }

  /**
   * Remaining duration of the grants that set the current value: the newest
   * grant for `refresh`, every grant for `sum`, the strongest grants
   * otherwise. Null when any of them has no duration; 0 when none is held.
   */
  remaining(grants: readonly StatusGrant[], id: string): number | null {
    const definition = this.require(id);
    const own = grants.filter((held) => held.id === id);
    if (own.length === 0) return 0;
    const stack = definition.stack ?? 'max';
    const current = this.strength(grants, id);
    const active = stack === 'refresh' ? own.slice(-1)
      : stack === 'unique' ? own.slice(0, 1)
        : stack === 'sum' ? own
          : own.filter((held) => held.strength === current);
    if (active.length === 0) return 0;
    if (active.some((held) => held.duration === null)) return null;
    return Math.max(0, ...active.map((held) => held.duration ?? 0));
  }

  /**
   * Merge statuses that a product derives from other state (equipment,
   * position, terrain) into the granted list. A derived status is skipped when
   * the same status is already granted, so one effect is never counted twice.
   */
  withDerived(grants: readonly StatusGrant[], derived: readonly StatusGrant[]): StatusGrant[] {
    this.checkAll(grants);
    this.checkAll(derived);
    const granted = new Set(grants.map((held) => held.id));
    return [
      ...grants.map(copy),
      ...derived.filter((held) => !granted.has(held.id) && held.strength > 0).map(copy),
    ];
  }

  /**
   * Find the trigger rules for one moment and situation, and fold the active
   * statuses into a product result. The query does not change any grant: call
   * {@link StatusCatalog.commit} with `uses` once the effect really happened.
   */
  query<TResult>(
    grants: readonly StatusGrant[],
    rules: readonly StatusTriggerRule[],
    moment: string,
    situation: string,
    handlers: StatusHandlers<TResult>,
  ): StatusQueryResult<TResult> {
    this.checkAll(grants);
    let result = handlers.initial();
    const matched: StatusMatch[] = [];
    const uses: string[] = [];
    for (const rule of rules) {
      if (rule.moment !== moment || rule.situation !== situation) continue;
      const strength = this.strength(grants, rule.status);
      if (strength <= 0) continue;
      const match: StatusMatch = {
        rule,
        strength,
        remaining: this.remaining(grants, rule.status),
      };
      const handler = handlers.effects[rule.effect];
      if (!handler) throw new RangeError(`no handler for status effect: ${rule.effect}`);
      result = handler(result, match);
      matched.push(match);
      if (rule.consumes) uses.push(rule.status);
    }
    return { result, matched, uses };
  }

  /** Count down each used status once (or `count` times) on its own clock. */
  commit(grants: readonly StatusGrant[], uses: readonly string[], count = 1): StatusUpdate {
    if (!Number.isSafeInteger(count) || count < 0) throw new RangeError('commit count must be a non-negative integer');
    let current: StatusUpdate = { grants: grants.map(copy), events: [] };
    for (const id of uses) {
      const clock = this.require(id).clock;
      if (clock === undefined) continue;
      for (let i = 0; i < count; i++) {
        const step = this.tick(current.grants, clock, id);
        current = { grants: step.grants, events: [...current.events, ...step.events] };
      }
    }
    return current;
  }
}

/** One authored trigger: while `status` is active at this moment and situation, apply `effect`. */
export interface StatusTriggerRule {
  /** Product-named moment, for example `'defense'` or `'round-end'`. */
  moment: string;
  /** Product-named situation within the moment, for example `'physical'`. */
  situation: string;
  status: string;
  /** Product-named effect, resolved by a handler. */
  effect: string;
  /** Whether using this rule should count the status down on its clock. */
  consumes?: boolean;
}

export interface StatusMatch {
  rule: StatusTriggerRule;
  strength: number;
  remaining: number | null;
}

/** Product handlers that give each effect name its meaning. */
export interface StatusHandlers<TResult> {
  initial(): TResult;
  effects: Readonly<Record<string, (result: TResult, match: StatusMatch) => TResult>>;
}

export interface StatusQueryResult<TResult> {
  result: TResult;
  matched: StatusMatch[];
  /** Statuses to pass to {@link StatusCatalog.commit} once the effect happened. */
  uses: string[];
}

// Conditions ---------------------------------------------------------------

/**
 * A condition over statuses and product facts.
 *
 * `has` reads statuses on one or more holders: by default it passes when any
 * holder has the status at `min` strength (default 1); `every` requires all of
 * them. `fact` reads a product value such as the current stage or a score.
 */
export type StatusCondition =
  | { has: string; holder?: string; min?: number; every?: boolean }
  | { fact: string; equals?: unknown; atLeast?: number; atMost?: number }
  | { all: readonly StatusCondition[] }
  | { any: readonly StatusCondition[] }
  | { not: StatusCondition };

/** Where conditions read their data. */
export interface ConditionContext {
  catalog: StatusCatalog;
  /** Grant lists for a holder reference. `'self'` is used when a condition names none. */
  holders(ref: string): readonly (readonly StatusGrant[])[];
  /** Product facts. A condition naming a fact fails when this returns undefined. */
  fact?(name: string): unknown;
}

export interface ConditionTrace {
  /** Position in the condition tree, for example `'all.1.not'`. */
  path: string;
  ok: boolean;
  detail: string;
}

export interface ConditionResult {
  ok: boolean;
  trace: ConditionTrace[];
}

function kindOf(condition: StatusCondition): 'has' | 'fact' | 'all' | 'any' | 'not' {
  if (!condition || typeof condition !== 'object') throw new TypeError('condition must be an object');
  const kinds = (['has', 'fact', 'all', 'any', 'not'] as const).filter((key) => key in condition);
  if (kinds.length !== 1) throw new TypeError('condition must have exactly one of has, fact, all, any, not');
  return kinds[0]!;
}

function evaluateAt(
  condition: StatusCondition,
  context: ConditionContext,
  path: string,
  trace: ConditionTrace[],
): boolean {
  const kind = kindOf(condition);
  let ok: boolean;
  let detail: string;
  if (kind === 'has') {
    const leaf = condition as Extract<StatusCondition, { has: string }>;
    nonEmpty(leaf.has, 'condition status');
    const holder = leaf.holder ?? 'self';
    const minimum = leaf.min ?? 1;
    const lists = context.holders(holder);
    const results = lists.map((grants) => context.catalog.has(grants, leaf.has, minimum));
    ok = leaf.every ? results.length > 0 && results.every(Boolean) : results.some(Boolean);
    detail = `${leaf.every ? 'every' : 'any'} ${holder} has ${leaf.has} >= ${minimum}`;
  } else if (kind === 'fact') {
    const leaf = condition as Extract<StatusCondition, { fact: string }>;
    nonEmpty(leaf.fact, 'condition fact');
    const value = context.fact?.(leaf.fact);
    ok = value !== undefined;
    if (ok && 'equals' in leaf) ok = Object.is(value, leaf.equals);
    if (ok && leaf.atLeast !== undefined) ok = typeof value === 'number' && value >= leaf.atLeast;
    if (ok && leaf.atMost !== undefined) ok = typeof value === 'number' && value <= leaf.atMost;
    detail = `fact ${leaf.fact} = ${JSON.stringify(value) ?? 'undefined'}`;
  } else if (kind === 'not') {
    const inner = (condition as { not: StatusCondition }).not;
    ok = !evaluateAt(inner, context, `${path}.not`, trace);
    detail = 'not';
  } else {
    const parts = kind === 'all'
      ? (condition as { all: readonly StatusCondition[] }).all
      : (condition as { any: readonly StatusCondition[] }).any;
    if (!Array.isArray(parts)) throw new TypeError(`${kind} must be an array`);
    const results = parts.map((part, index) => evaluateAt(part, context, `${path}.${kind}.${index}`, trace));
    ok = kind === 'all' ? results.every(Boolean) : results.some(Boolean);
    detail = kind;
  }
  trace.push({ path, ok, detail });
  return ok;
}

/** Evaluate a condition, with a trace of every step for debugging and narration. */
export function evaluateCondition(condition: StatusCondition, context: ConditionContext): ConditionResult {
  const trace: ConditionTrace[] = [];
  const ok = evaluateAt(condition, context, 'root', trace);
  return { ok, trace };
}

export interface Variant<T> {
  when: StatusCondition;
  value: T;
}

export interface VariantResult<T> {
  value: T;
  /** Index of the variant used, or null when the base value was used. */
  matched: number | null;
  trace: ConditionTrace[];
}

/**
 * Use the first variant whose condition holds, in authored order; otherwise
 * the base value. The base value must stand on its own.
 */
export function pickVariant<T>(
  base: T,
  variants: readonly Variant<T>[],
  context: ConditionContext,
): VariantResult<T> {
  const trace: ConditionTrace[] = [];
  for (const [index, variant] of variants.entries()) {
    const ok = evaluateAt(variant.when, context, `variant.${index}`, trace);
    if (ok) return { value: variant.value, matched: index, trace };
  }
  return { value: base, matched: null, trace };
}

// Authoring profiles ---------------------------------------------------------

/**
 * Which conditions a kind of content may use. For example, content that is
 * printed and checked by hand might allow one `has` on one holder reference
 * and only statuses marked `printable`.
 */
export interface ConditionProfile {
  /** Most leaves (`has` and `fact`) in one condition. */
  maxLeaves?: number;
  allowAll?: boolean;
  allowAny?: boolean;
  allowNot?: boolean;
  /** Require `not` to wrap a single leaf. */
  notLeafOnly?: boolean;
  /** Most nested combinators (`all`, `any`, `not`). */
  maxDepth?: number;
  /** Allowed holder references for `has`. */
  holders?: readonly string[];
  /** Allowed fact names; false forbids facts. */
  facts?: boolean | readonly string[];
  /** Allowed status ids. */
  statuses?: readonly string[];
  /** Require statuses to be registered and marked printable. */
  requirePrintable?: boolean;
  /** Allow `every` on `has`. */
  allowEvery?: boolean;
}

export interface ConditionProblem {
  path: string;
  code:
    | 'too-many-leaves' | 'too-deep' | 'all-not-allowed' | 'any-not-allowed' | 'not-not-allowed'
    | 'not-must-wrap-leaf' | 'holder-not-allowed' | 'fact-not-allowed' | 'status-not-allowed'
    | 'status-not-printable' | 'unknown-status' | 'every-not-allowed' | 'malformed';
  message: string;
}

/** Check a condition against an authoring profile. An empty list means it is allowed. */
export function validateCondition(
  condition: StatusCondition,
  profile: ConditionProfile,
  catalog?: StatusCatalog,
): ConditionProblem[] {
  const problems: ConditionProblem[] = [];
  let leaves = 0;
  const visit = (node: StatusCondition, path: string, depth: number): void => {
    let kind: ReturnType<typeof kindOf>;
    try {
      kind = kindOf(node);
    } catch (error) {
      problems.push({ path, code: 'malformed', message: (error as Error).message });
      return;
    }
    if (kind === 'has' || kind === 'fact') {
      leaves++;
      if (kind === 'has') {
        const leaf = node as Extract<StatusCondition, { has: string }>;
        const holder = leaf.holder ?? 'self';
        if (profile.holders && !profile.holders.includes(holder)) {
          problems.push({ path, code: 'holder-not-allowed', message: `holder ${holder} is not allowed here` });
        }
        if (leaf.every && profile.allowEvery === false) {
          problems.push({ path, code: 'every-not-allowed', message: 'every is not allowed here' });
        }
        if (profile.statuses && !profile.statuses.includes(leaf.has)) {
          problems.push({ path, code: 'status-not-allowed', message: `status ${leaf.has} is not allowed here` });
        }
        if (catalog || profile.requirePrintable) {
          const definition = catalog?.get(leaf.has);
          if (!definition) {
            problems.push({ path, code: 'unknown-status', message: `unknown status ${leaf.has}` });
          } else if (profile.requirePrintable && !definition.printable) {
            problems.push({ path, code: 'status-not-printable', message: `status ${leaf.has} is not printable` });
          }
        }
      } else {
        const name = (node as { fact: string }).fact;
        const facts = profile.facts ?? true;
        if (facts === false || (Array.isArray(facts) && !facts.includes(name))) {
          problems.push({ path, code: 'fact-not-allowed', message: `fact ${name} is not allowed here` });
        }
      }
      return;
    }
    const nested = depth + 1;
    if (profile.maxDepth !== undefined && nested > profile.maxDepth) {
      problems.push({ path, code: 'too-deep', message: `nesting deeper than ${profile.maxDepth}` });
    }
    if (kind === 'not') {
      if (profile.allowNot === false) problems.push({ path, code: 'not-not-allowed', message: 'not is not allowed here' });
      const inner = (node as { not: StatusCondition }).not;
      if (profile.notLeafOnly && !(inner && typeof inner === 'object' && ('has' in inner || 'fact' in inner))) {
        problems.push({ path, code: 'not-must-wrap-leaf', message: 'not may only wrap a single condition' });
      }
      visit(inner, `${path}.not`, nested);
      return;
    }
    if (kind === 'all' && profile.allowAll === false) problems.push({ path, code: 'all-not-allowed', message: 'all is not allowed here' });
    if (kind === 'any' && profile.allowAny === false) problems.push({ path, code: 'any-not-allowed', message: 'any is not allowed here' });
    const parts = (node as Record<string, unknown>)[kind];
    if (!Array.isArray(parts)) {
      problems.push({ path, code: 'malformed', message: `${kind} must be an array` });
      return;
    }
    parts.forEach((part: StatusCondition, index: number) => visit(part, `${path}.${kind}.${index}`, nested));
  };
  visit(condition, 'root', 0);
  if (profile.maxLeaves !== undefined && leaves > profile.maxLeaves) {
    problems.push({ path: 'root', code: 'too-many-leaves', message: `more than ${profile.maxLeaves} conditions` });
  }
  return problems;
}

/** Check every variant of a list against a profile. */
export function validateVariants<T>(
  variants: readonly Variant<T>[],
  profile: ConditionProfile,
  catalog?: StatusCatalog,
): ConditionProblem[] {
  return variants.flatMap((variant, index) => validateCondition(variant.when, profile, catalog)
    .map((problem) => ({ ...problem, path: `variant.${index}.${problem.path}` })));
}

// Award rules ------------------------------------------------------------------

/** Grant statuses once when a condition first holds, for example at the end of a match. */
export interface StatusAwardRule {
  id: string;
  when: StatusCondition;
  /** Holder reference and grant for each award. */
  grants: readonly { holder: string; grant: StatusGrant }[];
}

export interface StatusAwardOptions {
  context: ConditionContext;
  isAwarded(id: string): boolean;
  markAwarded(id: string): void;
  /** Apply one grant to the named holder; usually through {@link StatusCatalog.grant}. */
  apply(holder: string, grant: StatusGrant, rule: StatusAwardRule): void;
}

/**
 * Fire every award rule whose condition holds and that has not fired yet, in
 * authored order. Each rule is marked before its grants apply, so later rules
 * in the same pass see earlier awards.
 */
export function resolveStatusAwards(rules: readonly StatusAwardRule[], options: StatusAwardOptions): string[] {
  const byId = new Map<string, StatusAwardRule>();
  for (const rule of rules) {
    nonEmpty(rule.id, 'award rule id');
    if (byId.has(rule.id)) throw new Error(`award rule ids must be unique: ${rule.id}`);
    byId.set(rule.id, rule);
  }
  return resolveLatchedTriggers(
    options,
    rules.map((rule) => ({ id: rule.id, condition: rule.when, effects: rule.grants })),
    {
      isLatched: (state, id) => state.isAwarded(id),
      conditionMet: (state, condition) => evaluateCondition(condition, state.context).ok,
      latch: (state, id) => state.markAwarded(id),
      applyEffect: (state, effect, trigger) => state.apply(effect.holder, effect.grant, byId.get(trigger.id)!),
    },
  );
}
