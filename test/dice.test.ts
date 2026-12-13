import { describe, expect, it, vi } from 'vitest';
import {
  defineDie,
  mulberry32,
  rollDie,
  standardDie,
  type DieDefinition,
  type DieFace,
  type StandardDieSides,
} from '../src/engine/index.js';

describe('face-list dice', () => {
  it('keeps repeated symbols distinct and preserves numeric/string values', () => {
    const die = defineDie([
      { id: 'hit-a', value: 'hit' },
      { id: 'hit-b', value: 'hit' },
      { id: 'zero', value: 0 },
      { id: 'blank', value: '' },
    ]);
    expect([0, 0.25, 0.5, 1 - Number.EPSILON].map(sample => rollDie(die, () => sample)))
      .toEqual([
        { faceId: 'hit-a', faceIndex: 0, value: 'hit' },
        { faceId: 'hit-b', faceIndex: 1, value: 'hit' },
        { faceId: 'zero', faceIndex: 2, value: 0 },
        { faceId: 'blank', faceIndex: 3, value: '' },
      ]);
  });

  it('copies and freezes definitions while accepting their JSON round trips', () => {
    const faces = [{ id: 'one', value: -1.5 }];
    const die = defineDie(faces);
    faces[0]!.value = 9;
    faces.push({ id: 'two', value: 2 });
    expect(die.faces).toEqual([{ id: 'one', value: -1.5 }]);
    expect(Object.isFrozen(die)).toBe(true);
    expect(Object.isFrozen(die.faces)).toBe(true);
    expect(Object.isFrozen(die.faces[0])).toBe(true);
    expect(rollDie(JSON.parse(JSON.stringify(die)), () => 0.75))
      .toEqual({ faceId: 'one', faceIndex: 0, value: -1.5 });
  });

  it.each([4, 6, 8, 10, 12, 20] as const)('builds a standard D%i from the same model', sides => {
    const die = standardDie(sides);
    expect(die.faces).toEqual(Array.from({ length: sides }, (_, index) => ({
      id: `face-${index + 1}`, value: index + 1,
    })));
    for (let index = 0; index < sides; index++) {
      expect(rollDie(die, () => (index + 0.5) / sides))
        .toEqual({ faceId: `face-${index + 1}`, faceIndex: index, value: index + 1 });
    }
  });

  it('consumes one stream draw per roll without changing later draws', () => {
    const random = vi.fn(mulberry32(0));
    const die = standardDie(6);
    expect([rollDie(die, random), rollDie(die, random), rollDie(die, random)])
      .toEqual([
        { faceId: 'face-2', faceIndex: 1, value: 2 },
        { faceId: 'face-1', faceIndex: 0, value: 1 },
        { faceId: 'face-2', faceIndex: 1, value: 2 },
      ]);
    expect(random).toHaveBeenCalledTimes(3);
    expect(random()).toBe(0.1462021479383111);
  });

  it.each([
    null, undefined, {}, [], [null], [{ id: '', value: 1 }], [{ id: 1, value: 1 }],
    [{ id: 'a', value: 1 }, { id: 'a', value: 2 }],
    [{ id: 'a', value: NaN }], [{ id: 'a', value: Infinity }],
    [{ id: 'a', value: null }], [{ id: 'a', value: {} }], [{ id: 'a', value: true }],
  ].map(faces => ({ faces })))('rejects malformed faces without consuming a draw: %j', ({ faces }) => {
    const random = vi.fn(() => 0);
    expect(() => defineDie(faces as readonly DieFace[])).toThrow(TypeError);
    expect(() => rollDie({ faces } as DieDefinition, random)).toThrow(TypeError);
    expect(random).not.toHaveBeenCalled();
  });

  it('rejects a missing die without consuming a draw', () => {
    const random = vi.fn(() => 0);
    expect(() => rollDie(null as unknown as DieDefinition, random)).toThrow(TypeError);
    expect(random).not.toHaveBeenCalled();
  });

  it.each([0, 1, 5, 7, 100, 6.5, NaN])('rejects unsupported standard sides: %s', sides => {
    expect(() => standardDie(sides as StandardDieSides)).toThrow(RangeError);
  });

  it.each([-0.1, 1, 2, NaN, Infinity, -Infinity])('rejects invalid RNG sample: %s', sample => {
    const random = vi.fn(() => sample);
    expect(() => rollDie(standardDie(6), random)).toThrow(RangeError);
    expect(random).toHaveBeenCalledTimes(1);
  });
});
