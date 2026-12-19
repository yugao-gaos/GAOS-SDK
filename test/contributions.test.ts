import { describe, expect, it } from 'vitest';
import {
  ContributionLedger,
  SHAPLEY_MAX_PLAYERS,
  shapleyValues,
} from '../src/engine/index.js';

describe('contribution ledger', () => {
  it('keeps credited amounts in order and ignores amounts of zero or less', () => {
    const ledger = new ContributionLedger<'north' | 'south', 'north' | 'south' | 'team', 'supplied' | 'used'>();
    ledger.credit({ provider: 'north', effect: 'Shield' }, 'south', 'supplied', 'shield', 2);
    ledger.credit({ provider: 'north', effect: 'Shield' }, 'south', 'used', 'shield', 0);
    ledger.credit({ provider: 'south', effect: 'Rally' }, 'team', 'used', 'tempo', -1);
    ledger.credit({ provider: 'south', effect: 'Rally' }, 'team', 'used', 'tempo');
    expect(ledger.records).toEqual([
      { provider: 'north', effect: 'Shield', beneficiary: 'south', stage: 'supplied', metric: 'shield', amount: 2 },
      { provider: 'south', effect: 'Rally', beneficiary: 'team', stage: 'used', metric: 'tempo', amount: 1 },
    ]);
  });

  it('credits a tracked effect to the provider that started it until it is cleared', () => {
    const ledger = new ContributionLedger();
    ledger.effect('poison', 'boss', 'used', 'damage', 3);
    expect(ledger.records).toEqual([]);
    ledger.track('poison', { provider: 'west', effect: 'Venom' });
    expect(ledger.tracked('poison')).toEqual({ provider: 'west', effect: 'Venom' });
    ledger.effect('poison', 'boss', 'used', 'damage', 3);
    ledger.clear('poison');
    ledger.effect('poison', 'boss', 'used', 'damage', 3);
    expect(ledger.tracked('poison')).toBeUndefined();
    expect(ledger.records).toEqual([
      { provider: 'west', effect: 'Venom', beneficiary: 'boss', stage: 'used', metric: 'damage', amount: 3 },
    ]);
  });
});

describe('Shapley values', () => {
  it('splits a symmetric game evenly and an additive game by each player\'s own worth', () => {
    const even = shapleyValues(['a', 'b', 'c'], coalition => coalition.length >= 2 ? 1 : 0);
    for (const value of even.values()) expect(value).toBeCloseTo(1 / 3, 12);
    const own: Record<string, number> = { a: 5, b: 2, c: 0 };
    const additive = shapleyValues(['a', 'b', 'c'], coalition =>
      coalition.reduce((sum, player) => sum + own[player]!, 0));
    expect([...additive]).toEqual([['a', 5], ['b', 2], ['c', 0]]);
  });

  it('sums to the whole team against nobody and asks about every group once, in the players\' order', () => {
    const asked: string[] = [];
    const worth = (coalition: readonly string[]): number => {
      asked.push(coalition.join(''));
      return coalition.includes('a') && coalition.includes('b') ? 0.9 : coalition.length * 0.1;
    };
    const values = shapleyValues(['a', 'b', 'c'], worth);
    expect(asked).toEqual(['', 'a', 'b', 'ab', 'c', 'ac', 'bc', 'abc']);
    const total = [...values.values()].reduce((sum, value) => sum + value, 0);
    expect(total).toBeCloseTo(0.9, 12);
    expect(values.get('a')).toBeCloseTo(values.get('b')!, 12);
  });

  it('gives nothing to share with no players and refuses repeats, too many players and non-finite worth', () => {
    expect(shapleyValues([], () => 7).size).toBe(0);
    expect(() => shapleyValues(['a', 'a'], () => 0)).toThrow(RangeError);
    expect(() => shapleyValues(Array.from({ length: SHAPLEY_MAX_PLAYERS + 1 }, (_, i) => i), () => 0))
      .toThrow(RangeError);
    expect(() => shapleyValues(['a'], () => Number.NaN)).toThrow(RangeError);
  });
});
