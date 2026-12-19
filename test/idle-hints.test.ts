import { describe, expect, it, vi } from 'vitest';
import { createIdleHints, type IdleHint, type IdleHintDecision } from '../src/room-host.js';

function harness(overrides: { idleMs?: number; suspended?: () => boolean } = {}) {
  let time = 0;
  let decision: IdleHintDecision | undefined;
  const shown: IdleHint[] = [];
  const cleared: IdleHint[] = [];
  const reads: string[] = [];
  const hints = createIdleHints({
    seat: 'north',
    read: (seat) => {
      reads.push(seat);
      return decision;
    },
    onHint: (hint) => shown.push(hint),
    onClear: (hint) => cleared.push(hint),
    idleMs: overrides.idleMs ?? 1000,
    now: () => time,
    schedule: false,
    ...(overrides.suspended ? { suspended: overrides.suspended } : {}),
  });
  return {
    hints,
    shown,
    cleared,
    reads,
    advance(ms: number) { time += ms; hints.check(); },
    decide(key: string | undefined, message: string | undefined = `hint for ${key}`) {
      decision = key === undefined ? undefined : { key, message: () => message };
      hints.check();
    },
  };
}

describe('idle hints', () => {
  it('shows one hint after the seat has been idle on a decision', () => {
    const run = harness();
    run.decide('choose-target');
    run.advance(999);
    expect(run.shown).toEqual([]);
    run.advance(1);
    expect(run.shown).toEqual([{ seat: 'north', key: 'choose-target', message: 'hint for choose-target' }]);
    expect(run.hints.hint).toEqual(run.shown[0]);
    run.advance(5000);
    expect(run.shown).toHaveLength(1);
    expect(run.reads.every((seat) => seat === 'north')).toBe(true);
  });

  it('activity hides the hint and does not bring it back for the same decision', () => {
    const run = harness();
    run.decide('plan');
    run.advance(1000);
    run.hints.activity();
    expect(run.cleared).toEqual([{ seat: 'north', key: 'plan', message: 'hint for plan' }]);
    expect(run.hints.hint).toBeUndefined();
    run.advance(5000);
    expect(run.shown).toHaveLength(1);
  });

  it('activity restarts the idle wait before a hint', () => {
    const run = harness();
    run.decide('plan');
    run.advance(800);
    run.hints.activity();
    run.advance(800);
    expect(run.shown).toEqual([]);
    run.advance(200);
    expect(run.shown).toHaveLength(1);
  });

  it('a new decision hides the old hint and waits again', () => {
    const run = harness();
    run.decide('first');
    run.advance(1000);
    run.decide('second');
    expect(run.cleared.map((hint) => hint.key)).toEqual(['first']);
    run.advance(999);
    expect(run.shown.map((hint) => hint.key)).toEqual(['first']);
    run.advance(1);
    expect(run.shown.map((hint) => hint.key)).toEqual(['first', 'second']);
  });

  it('no decision, or a suspended table, hides the hint and resets the wait', () => {
    let hidden = false;
    const run = harness({ suspended: () => hidden });
    run.decide('plan');
    run.advance(1000);
    run.decide(undefined);
    expect(run.cleared).toHaveLength(1);
    run.decide('next');
    run.advance(500);
    hidden = true;
    run.advance(5000);
    hidden = false;
    run.advance(0); // the decision is seen again: the wait starts here
    run.advance(999);
    expect(run.shown.map((hint) => hint.key)).toEqual(['plan']);
    run.advance(1);
    expect(run.shown.map((hint) => hint.key)).toEqual(['plan', 'next']);
  });

  it('tries again when the product has no message yet', () => {
    let message: string | undefined;
    const shown: IdleHint[] = [];
    let time = 0;
    const hints = createIdleHints({
      seat: 'west',
      read: () => ({ key: 'plan', message: () => message }),
      onHint: (hint) => shown.push(hint),
      idleMs: 100,
      now: () => time,
      schedule: false,
    });
    hints.check();
    time = 200;
    hints.check();
    message = '';
    hints.check();
    expect(shown).toEqual([]);
    message = 'pick a card';
    hints.check();
    expect(shown).toEqual([{ seat: 'west', key: 'plan', message: 'pick a card' }]);
  });

  it('cancel stops checks, hides the hint and makes later calls do nothing', () => {
    const run = harness();
    run.decide('plan');
    run.advance(1000);
    run.hints.cancel();
    expect(run.cleared).toHaveLength(1);
    run.hints.cancel();
    run.hints.activity();
    run.decide('other');
    run.advance(5000);
    expect(run.shown).toHaveLength(1);
    expect(run.cleared).toHaveLength(1);
  });

  it('checks on its own with the default timer and stops it on cancel', () => {
    // Fake only the interval timer: faking every clock can stall the runner's own hooks on older Node versions.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const shown: IdleHint[] = [];
      let time = 0;
      const hints = createIdleHints({
        seat: 'east',
        read: () => ({ key: 'plan', message: () => 'take your time' }),
        onHint: (hint) => shown.push(hint),
        now: () => time,
      });
      vi.advanceTimersByTime(500); // the decision is seen at time 0
      time = 25_000;
      vi.advanceTimersByTime(500);
      expect(shown).toEqual([{ seat: 'east', key: 'plan', message: 'take your time' }]);
      hints.cancel();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses an injected scheduler and rejects bad timings', () => {
    const stop = vi.fn();
    const schedule = vi.fn(() => stop);
    const hints = createIdleHints({
      seat: 'south',
      read: () => undefined,
      onHint: () => undefined,
      checkEveryMs: 250,
      schedule,
    });
    expect(schedule).toHaveBeenCalledWith(hints.check, 250);
    hints.cancel();
    expect(stop).toHaveBeenCalledTimes(1);
    const base = { seat: 'south', read: () => undefined, onHint: () => undefined, schedule: false as const };
    expect(() => createIdleHints({ ...base, idleMs: -1 })).toThrow(RangeError);
    expect(() => createIdleHints({ ...base, idleMs: Number.POSITIVE_INFINITY })).toThrow(RangeError);
    expect(() => createIdleHints({ ...base, checkEveryMs: 0 })).toThrow(RangeError);
  });
});
