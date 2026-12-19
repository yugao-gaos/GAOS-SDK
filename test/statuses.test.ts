import { describe, expect, it } from 'vitest';
import {
  StatusCatalog,
  evaluateCondition,
  pickVariant,
  resolveStatusAwards,
  validateCondition,
  validateVariants,
  type ConditionContext,
  type ConditionProfile,
  type StatusCondition,
  type StatusGrant,
  type StatusHandlers,
  type StatusTriggerRule,
} from '../src/statuses.js';

const catalog = () => new StatusCatalog([
  { id: 'armor-up', clock: 'round', stack: 'max', defaults: { duration: 2, strength: 2 }, label: 'Armor up' },
  { id: 'guard', clock: 'use', stack: 'sum', cap: 3 },
  { id: 'trail', clock: 'use', stack: 'refresh' },
  { id: 'burn', clock: 'round', stack: 'refresh' },
  { id: 'heat-proof', impliedBy: ['armor-up'] },
  { id: 'badge', stack: 'unique', printable: true, scope: 'player' },
  { id: 'secret-badge', stack: 'unique', scope: 'player' },
  { id: 'stance-calm', stack: 'unique', exclusiveGroup: 'stance' },
  { id: 'stance-bold', stack: 'unique', exclusiveGroup: 'stance' },
]);
const g = (id: string, source: string, duration: number | null, strength: number): StatusGrant =>
  ({ id, source, duration, strength });

describe('status catalog', () => {
  it('validates definitions and keeps registration order', () => {
    expect(() => new StatusCatalog([{ id: '' }])).toThrow(TypeError);
    expect(() => new StatusCatalog([{ id: 'a', stack: 'bad' as never }])).toThrow(TypeError);
    expect(() => new StatusCatalog([{ id: 'a', cap: -1 }])).toThrow(RangeError);
    expect(() => new StatusCatalog([{ id: 'a' }, { id: 'a' }])).toThrow(/already registered/);
    const statuses = catalog();
    expect(statuses.list().map((d) => d.id).slice(0, 3)).toEqual(['armor-up', 'guard', 'trail']);
    expect(statuses.order('burn')).toBe(3);
    expect(() => statuses.require('missing')).toThrow(RangeError);
  });

  it('fills grants from defaults', () => {
    const statuses = catalog();
    expect(statuses.make('armor-up', 'a')).toEqual(g('armor-up', 'a', 2, 2));
    expect(statuses.make('guard', 'a')).toEqual(g('guard', 'a', null, 1));
    expect(statuses.make('armor-up', 'a', null, 5)).toEqual(g('armor-up', 'a', null, 5));
    expect(() => statuses.make('guard', '')).toThrow(TypeError);
  });

  it('keeps independent max grants and reads the strongest', () => {
    const statuses = catalog();
    let state = statuses.grant([], g('armor-up', 'a', 2, 2)).grants;
    state = statuses.grant(state, g('armor-up', 'b', 1, 3)).grants;
    expect(state).toHaveLength(2);
    expect(statuses.strength(state, 'armor-up')).toBe(3);
    expect(statuses.remaining(state, 'armor-up')).toBe(1);
    state = statuses.tick(state, 'round').grants;
    expect(statuses.strength(state, 'armor-up')).toBe(2);
    expect(statuses.remaining(state, 'armor-up')).toBe(1);
  });

  it('refreshes only the same source and reads the newest grant', () => {
    const statuses = catalog();
    let state = statuses.grant([], g('burn', 'a', 2, 1)).grants;
    state = statuses.grant(state, g('burn', 'b', 3, 2)).grants;
    const update = statuses.grant(state, g('burn', 'a', 1, 4));
    expect(update.events.map((e) => e.type)).toEqual(['refreshed']);
    expect(update.grants.map((x) => x.source)).toEqual(['b', 'a']);
    expect(statuses.strength(update.grants, 'burn')).toBe(4);
    expect(statuses.remaining(update.grants, 'burn')).toBe(1);
  });

  it('caps sums, reports trimming and rejects grants at the cap', () => {
    const statuses = catalog();
    let update = statuses.grant([], g('guard', 'a', null, 2));
    update = statuses.grant(update.grants, g('guard', 'b', null, 5));
    expect(update.events).toEqual([
      { type: 'capped', grant: g('guard', 'b', null, 1), requested: 5 },
      { type: 'granted', grant: g('guard', 'b', null, 1) },
    ]);
    expect(statuses.strength(update.grants, 'guard')).toBe(3);
    const full = statuses.grant(update.grants, g('guard', 'c', null, 1));
    expect(full.events[0]).toMatchObject({ type: 'rejected', reason: 'at-cap' });
    expect(full.grants).toEqual(update.grants);
  });

  it('rejects empty grants and duplicates of unique statuses', () => {
    const statuses = catalog();
    expect(statuses.grant([], g('guard', 'a', null, 0)).events[0]).toMatchObject({ reason: 'non-positive' });
    expect(statuses.grant([], g('burn', 'a', 0, 1)).events[0]).toMatchObject({ reason: 'non-positive' });
    const first = statuses.grant([], g('badge', 'match-1', null, 1)).grants;
    const again = statuses.grant(first, g('badge', 'match-2', null, 1));
    expect(again.events[0]).toMatchObject({ type: 'rejected', reason: 'duplicate' });
    expect(again.grants).toEqual(first);
    expect(statuses.remaining(first, 'badge')).toBeNull();
  });

  it('displaces other members of an exclusive group', () => {
    const statuses = catalog();
    const calm = statuses.grant([g('badge', 'x', null, 1)], g('stance-calm', 'ending', null, 1)).grants;
    const bold = statuses.grant(calm, g('stance-bold', 'ending-2', null, 1));
    expect(bold.events.map((e) => e.type)).toEqual(['displaced', 'granted']);
    expect(bold.grants.map((x) => x.id)).toEqual(['badge', 'stance-bold']);
  });

  it('counts implied statuses as strength one', () => {
    const statuses = catalog();
    const state = [g('armor-up', 'a', 2, 2)];
    expect(statuses.strength(state, 'heat-proof')).toBe(1);
    expect(statuses.has(statuses.tick(statuses.tick(state, 'round').grants, 'round').grants, 'heat-proof')).toBe(false);
  });

  it('spends oldest grants first and removes by source', () => {
    const statuses = catalog();
    const state = [g('guard', 'a', null, 1), g('guard', 'b', null, 2)];
    const spent = statuses.spend(state, 'guard', 2);
    expect(spent.grants).toEqual([g('guard', 'b', null, 1)]);
    expect(spent.events.map((e) => e.type)).toEqual(['spent', 'expired', 'spent']);
    const removed = statuses.remove(state, 'guard', 'b');
    expect(removed.grants).toEqual([g('guard', 'a', null, 1)]);
    expect(statuses.remove(state, 'guard').grants).toEqual([]);
  });

  it('ticks only the named clock and status', () => {
    const statuses = catalog();
    const state = [g('armor-up', 'a', 1, 2), g('burn', 'b', 2, 1), g('trail', 'c', 2, 1), g('guard', 'd', null, 1)];
    const round = statuses.tick(state, 'round');
    expect(round.grants).toEqual([g('burn', 'b', 1, 1), g('trail', 'c', 2, 1), g('guard', 'd', null, 1)]);
    expect(round.events).toEqual([{ type: 'expired', grant: g('armor-up', 'a', 1, 2) }]);
    expect(statuses.tick(state, 'round', 'burn').grants[0]).toEqual(g('armor-up', 'a', 1, 2));
  });

  it('does not double count derived statuses', () => {
    const statuses = catalog();
    const merged = statuses.withDerived([g('guard', 'token', null, 1)], [g('guard', 'gear', null, 1), g('armor-up', 'gear', null, 1), g('burn', 'map', null, 0)]);
    expect(merged.map((x) => `${x.id}:${x.source}`)).toEqual(['guard:token', 'armor-up:gear']);
  });

  it('never mutates its inputs and stays plain data', () => {
    const statuses = catalog();
    const state = [g('guard', 'a', null, 2)];
    const before = JSON.stringify(state);
    statuses.grant(state, g('guard', 'b', null, 1));
    statuses.spend(state, 'guard', 1);
    statuses.tick(state, 'use');
    expect(JSON.stringify(state)).toBe(before);
    expect(() => statuses.grant([g('missing', 'a', null, 1)], g('guard', 'b', null, 1))).toThrow(RangeError);
    expect(() => statuses.grant([], g('guard', 'a', 1.5, 1))).toThrow(RangeError);
  });
});

describe('status triggers', () => {
  const rules: StatusTriggerRule[] = [
    { moment: 'defense', situation: 'physical', status: 'armor-up', effect: 'add' },
    { moment: 'defense', situation: 'physical', status: 'guard', effect: 'add', consumes: true },
    { moment: 'hazard', situation: 'heat', status: 'heat-proof', effect: 'prevent' },
    { moment: 'after-move', situation: 'moved', status: 'trail', effect: 'trail', consumes: true },
  ];
  interface Result { add: number; prevent: boolean; trail: number }
  const handlers: StatusHandlers<Result> = {
    initial: () => ({ add: 0, prevent: false, trail: 0 }),
    effects: {
      add: (r, m) => ({ ...r, add: r.add + m.strength }),
      prevent: (r) => ({ ...r, prevent: true }),
      trail: (r, m) => ({ ...r, trail: m.remaining ?? 0 }),
    },
  };

  it('folds matching statuses through product handlers without changing grants', () => {
    const statuses = catalog();
    const state = [g('armor-up', 'a', 2, 2), g('guard', 'b', null, 1), g('trail', 'c', 3, 1)];
    const defense = statuses.query(state, rules, 'defense', 'physical', handlers);
    expect(defense.result.add).toBe(3);
    expect(defense.uses).toEqual(['guard']);
    expect(statuses.query(state, rules, 'hazard', 'heat', handlers).result.prevent).toBe(true);
    const moved = statuses.query(state, rules, 'after-move', 'moved', handlers);
    expect(moved.result.trail).toBe(3);
    const committed = statuses.commit(state, moved.uses, 2);
    expect(statuses.remaining(committed.grants, 'trail')).toBe(1);
    expect(statuses.commit(state, defense.uses).grants).toEqual(state);
    expect(() => statuses.query(state, [{ ...rules[0]!, effect: 'odd' }], 'defense', 'physical', handlers)).toThrow(/no handler/);
  });
});

describe('status conditions', () => {
  const statuses = catalog();
  const players: Record<string, StatusGrant[]> = {
    self: [g('badge', 'm1', null, 1)],
    ally: [g('secret-badge', 'm2', null, 1)],
  };
  const context: ConditionContext = {
    catalog: statuses,
    holders: (ref) => ref === 'group' ? Object.values(players) : ref in players ? [players[ref]!] : [],
    fact: (name) => ({ stage: 2, mode: 'online' } as Record<string, unknown>)[name],
  };

  it('evaluates has, facts and combinators with a trace', () => {
    expect(evaluateCondition({ has: 'badge' }, context).ok).toBe(true);
    expect(evaluateCondition({ has: 'secret-badge', holder: 'group' }, context).ok).toBe(true);
    expect(evaluateCondition({ has: 'secret-badge', holder: 'group', every: true }, context).ok).toBe(false);
    expect(evaluateCondition({ has: 'badge', min: 2 }, context).ok).toBe(false);
    expect(evaluateCondition({ has: 'badge', holder: 'nobody', every: true }, context).ok).toBe(false);
    expect(evaluateCondition({ fact: 'stage', atLeast: 2, atMost: 3 }, context).ok).toBe(true);
    expect(evaluateCondition({ fact: 'mode', equals: 'offline' }, context).ok).toBe(false);
    expect(evaluateCondition({ fact: 'missing' }, context).ok).toBe(false);
    const result = evaluateCondition({ all: [{ has: 'badge' }, { not: { fact: 'mode', equals: 'offline' } }] }, context);
    expect(result.ok).toBe(true);
    expect(result.trace.map((t) => t.path)).toEqual(['root.all.0', 'root.all.1.not', 'root.all.1', 'root']);
    expect(evaluateCondition({ any: [{ fact: 'missing' }, { has: 'badge' }] }, context).ok).toBe(true);
    expect(() => evaluateCondition({ has: 'badge', fact: 'stage' } as never, context)).toThrow(TypeError);
  });

  it('uses the first matching variant, otherwise the base value', () => {
    const variants = [
      { when: { has: 'stance-calm' } as StatusCondition, value: 'calm line' },
      { when: { has: 'badge' } as StatusCondition, value: 'badge line' },
      { when: { fact: 'stage', equals: 2 } as StatusCondition, value: 'stage line' },
    ];
    expect(pickVariant('base', variants, context)).toMatchObject({ value: 'badge line', matched: 1 });
    expect(pickVariant('base', [variants[0]!], context)).toMatchObject({ value: 'base', matched: null });
  });

  it('checks authoring profiles', () => {
    const printed: ConditionProfile = {
      maxLeaves: 1, allowAll: false, allowAny: false, allowNot: false, allowEvery: false,
      holders: ['group'], facts: false, requirePrintable: true,
    };
    expect(validateCondition({ has: 'badge', holder: 'group' }, printed, statuses)).toEqual([]);
    expect(validateCondition({ has: 'secret-badge', holder: 'group' }, printed, statuses).map((p) => p.code))
      .toEqual(['status-not-printable']);
    expect(validateCondition({ has: 'badge' }, printed, statuses).map((p) => p.code)).toEqual(['holder-not-allowed']);
    expect(validateCondition({ all: [{ has: 'badge', holder: 'group' }, { fact: 'stage' }] }, printed, statuses)
      .map((p) => p.code)).toEqual(['all-not-allowed', 'fact-not-allowed', 'too-many-leaves']);
    expect(validateCondition({ has: 'nothing', holder: 'group' }, printed, statuses).map((p) => p.code)).toEqual(['unknown-status']);

    const authored: ConditionProfile = { maxLeaves: 3, allowAny: false, notLeafOnly: true, maxDepth: 2 };
    expect(validateCondition({ all: [{ has: 'badge' }, { not: { fact: 'stage' } }] }, authored)).toEqual([]);
    expect(validateCondition({ not: { all: [{ has: 'badge' }] } }, authored).map((p) => p.code)).toEqual(['not-must-wrap-leaf']);
    expect(validateCondition({ all: [{ has: 'a' }, { has: 'b' }, { has: 'c' }, { has: 'd' }] }, authored).map((p) => p.code))
      .toEqual(['too-many-leaves']);
    expect(validateCondition({ all: [{ all: [{ all: [{ has: 'a' }] }] }] }, authored).map((p) => p.code)).toEqual(['too-deep']);
    expect(validateCondition({ any: [{ has: 'a' }] }, authored).map((p) => p.code)).toEqual(['any-not-allowed']);
    expect(validateCondition({} as never, authored).map((p) => p.code)).toEqual(['malformed']);
    expect(validateVariants([{ when: { has: 'badge' }, value: 1 }, { when: { has: 'badge', holder: 'group' }, value: 2 }], printed, statuses))
      .toEqual([{ path: 'variant.0.root', code: 'holder-not-allowed', message: 'holder self is not allowed here' }]);
  });
});

describe('status awards', () => {
  it('fires each rule once, in order, and later rules see earlier awards', () => {
    const statuses = catalog();
    const holders: Record<string, StatusGrant[]> = { self: [] };
    const awarded: string[] = [];
    const context: ConditionContext = {
      catalog: statuses,
      holders: (ref) => [holders[ref] ?? []],
      fact: (name) => (name === 'won' ? true : undefined),
    };
    const rules = [
      { id: 'first-win', when: { fact: 'won', equals: true } as StatusCondition, grants: [{ holder: 'self', grant: g('badge', 'first-win', null, 1) }] },
      { id: 'follow-up', when: { has: 'badge' } as StatusCondition, grants: [{ holder: 'self', grant: g('stance-calm', 'follow-up', null, 1) }] },
      { id: 'never', when: { fact: 'lost' } as StatusCondition, grants: [{ holder: 'self', grant: g('stance-bold', 'never', null, 1) }] },
    ];
    const options = {
      context,
      isAwarded: (id: string) => awarded.includes(id),
      markAwarded: (id: string) => { awarded.push(id); },
      apply: (holder: string, grant: StatusGrant) => { holders[holder] = statuses.grant(holders[holder] ?? [], grant).grants; },
    };
    expect(resolveStatusAwards(rules, options)).toEqual(['first-win', 'follow-up']);
    expect(resolveStatusAwards(rules, options)).toEqual([]);
    expect(holders.self!.map((x) => x.id)).toEqual(['badge', 'stance-calm']);
    expect(() => resolveStatusAwards([rules[0]!, rules[0]!], options)).toThrow(/unique/);
  });
});
