import { describe, expect, it } from 'vitest';
import {
  DecisionStopwatch,
  decisionTimingStats,
  summarizeDecisionTimes,
  type DecisionTimingRecord,
} from '../src/engine/index.js';

type Seat = 'north' | 'east' | 'south' | 'west';
type Phase = 'plan' | 'target' | 'respond';

function manualClock(start = 0) {
  let time = start;
  return {
    now: () => time,
    set: (value: number) => { time = value; },
    advance: (ms: number) => { time += ms; },
  };
}

describe('decision timing statistics', () => {
  it('gives zeros for no durations', () => {
    expect(decisionTimingStats([])).toEqual({ count: 0, totalMs: 0, meanMs: 0, medianMs: 0, maxMs: 0 });
  });

  it('reports count, total, mean, median and max for odd and even counts', () => {
    expect(decisionTimingStats([30, 10, 20])).toEqual({ count: 3, totalMs: 60, meanMs: 20, medianMs: 20, maxMs: 30 });
    expect(decisionTimingStats([40, 10, 30, 20])).toEqual({ count: 4, totalMs: 100, meanMs: 25, medianMs: 25, maxMs: 40 });
  });
});

describe('decision stopwatch', () => {
  it('times one decision per seat and keeps records in the order they end', () => {
    const clock = manualClock(100);
    const watch = new DecisionStopwatch<Seat, Phase>({ now: clock.now });
    watch.start({ seat: 'north', phase: 'plan' });
    clock.advance(50);
    watch.start({ seat: 'east', phase: 'plan' });
    clock.advance(30);
    expect(watch.stop('east')).toMatchObject({ seat: 'east', status: 'complete', activeMs: 30, startedAt: 150, endedAt: 180 });
    clock.advance(20);
    expect(watch.stop('north')).toMatchObject({ seat: 'north', status: 'complete', activeMs: 100, pausedMs: 0 });
    expect(watch.records.map((record) => record.seat)).toEqual(['east', 'north']);
    expect(watch.stop('north')).toBeUndefined();
  });

  it('ignores a repeated start of the same decision and abandons a different one', () => {
    const clock = manualClock();
    const watch = new DecisionStopwatch<Seat, Phase>({ now: clock.now });
    watch.start({ seat: 'south', phase: 'target', id: 'a' });
    clock.advance(10);
    watch.start({ seat: 'south', phase: 'target', id: 'a' });
    clock.advance(10);
    watch.start({ seat: 'south', phase: 'target', id: 'b' });
    clock.advance(5);
    watch.stop('south');
    expect(watch.records).toEqual([
      { seat: 'south', phase: 'target', id: 'a', status: 'abandoned', startedAt: 0, endedAt: 20, activeMs: 20, pausedMs: 0 },
      { seat: 'south', phase: 'target', id: 'b', status: 'complete', startedAt: 20, endedAt: 25, activeMs: 5, pausedMs: 0 },
    ]);
  });

  it('moves paused time out of active time for every open decision', () => {
    const clock = manualClock();
    const watch = new DecisionStopwatch<Seat, Phase>({ now: clock.now });
    watch.start({ seat: 'north', phase: 'plan' });
    watch.start({ seat: 'west', phase: 'plan' });
    clock.advance(10);
    watch.pause();
    expect(watch.paused).toBe(true);
    clock.advance(1000);
    expect(watch.current('north')).toMatchObject({ activeMs: 10, pausedMs: 1000 });
    watch.resume();
    clock.advance(5);
    expect(watch.stop('north')).toMatchObject({ activeMs: 15, pausedMs: 1000 });
    expect(watch.pending()).toEqual([
      { seat: 'west', phase: 'plan', startedAt: 0, activeMs: 15, pausedMs: 1000 },
    ]);
  });

  it('follows the pending decisions with sync', () => {
    const clock = manualClock();
    const watch = new DecisionStopwatch<Seat, Phase>({ now: clock.now });
    watch.sync([{ seat: 'north', phase: 'plan' }, { seat: 'east', phase: 'plan' }]);
    clock.advance(10);
    // East answered; north is now asked something else; south is new.
    watch.sync([{ seat: 'south', phase: 'respond' }, { seat: 'north', phase: 'target' }]);
    clock.advance(4);
    watch.sync([]);
    expect(watch.records.map(({ seat, phase, status, activeMs }) => [seat, phase, status, activeMs])).toEqual([
      ['east', 'plan', 'complete', 10],
      ['north', 'plan', 'abandoned', 10],
      ['south', 'respond', 'complete', 4],
      ['north', 'target', 'complete', 4],
    ]);
    expect(() => watch.sync([{ seat: 'north', phase: 'plan' }, { seat: 'north', phase: 'target' }]))
      .toThrow(RangeError);
  });

  it('never shortens a decision when the clock steps back and rejects non-finite readings', () => {
    const clock = manualClock(100);
    const watch = new DecisionStopwatch<Seat, Phase>({ now: clock.now });
    watch.start({ seat: 'north', phase: 'plan' });
    clock.set(150);
    watch.current('north');
    clock.set(120);
    expect(watch.stop('north')).toMatchObject({ activeMs: 50, endedAt: 150 });
    clock.set(Number.NaN);
    expect(() => watch.start({ seat: 'north', phase: 'plan' })).toThrow(TypeError);
  });

  it('reset abandons open decisions, returns the records and keeps the paused state', () => {
    const clock = manualClock();
    const watch = new DecisionStopwatch<Seat, Phase>({ now: clock.now });
    watch.start({ seat: 'north', phase: 'plan' });
    clock.advance(5);
    watch.stop('north');
    watch.start({ seat: 'east', phase: 'plan' });
    watch.pause();
    clock.advance(5);
    const previous = watch.reset();
    // A fresh run may use a new clock baseline: the reading after reset is not clamped.
    clock.set(0);
    expect(previous.map((record) => [record.seat, record.status])).toEqual([['north', 'complete'], ['east', 'abandoned']]);
    expect(watch.records).toEqual([]);
    expect(watch.pending()).toEqual([]);
    expect(watch.paused).toBe(true);
    watch.resume();
    watch.start({ seat: 'south', phase: 'plan' });
    clock.advance(3);
    expect(watch.stop('south')).toMatchObject({ startedAt: 0, activeMs: 3 });
  });

  it('returns copies so callers cannot change the records', () => {
    const watch = new DecisionStopwatch<Seat, Phase>({ now: () => 0 });
    watch.start({ seat: 'north', phase: 'plan' });
    const record = watch.stop('north')!;
    record.activeMs = 999;
    (watch.records[0] as DecisionTimingRecord<Seat, Phase>).activeMs = 999;
    expect(watch.records[0]!.activeMs).toBe(0);
  });

  it('works with the default clock', () => {
    const watch = new DecisionStopwatch();
    watch.start({ seat: 'north', phase: 'plan' });
    const record = watch.stop('north')!;
    expect(record.activeMs).toBeGreaterThanOrEqual(0);
    expect(record.endedAt).toBeGreaterThanOrEqual(record.startedAt);
  });
});

describe('decision timing summaries', () => {
  it('groups completed decisions by seat, phase and both in a stable order', () => {
    const clock = manualClock();
    const watch = new DecisionStopwatch<Seat, Phase>({ now: clock.now });
    const time = (seat: Seat, phase: Phase, ms: number) => {
      watch.start({ seat, phase });
      clock.advance(ms);
      watch.stop(seat);
    };
    time('west', 'target', 40);
    time('east', 'plan', 10);
    time('west', 'plan', 30);
    time('east', 'plan', 20);
    watch.start({ seat: 'south', phase: 'respond' });
    clock.advance(500);
    watch.abandon('south');

    const summary = watch.summary();
    expect(summary.abandoned).toBe(1);
    expect(summary.overall).toEqual({ count: 4, totalMs: 100, meanMs: 25, medianMs: 25, maxMs: 40 });
    expect(summary.bySeat).toEqual([
      { seat: 'east', count: 2, totalMs: 30, meanMs: 15, medianMs: 15, maxMs: 20 },
      { seat: 'west', count: 2, totalMs: 70, meanMs: 35, medianMs: 35, maxMs: 40 },
    ]);
    expect(summary.byPhase.map((entry) => [entry.phase, entry.count, entry.totalMs])).toEqual([
      ['plan', 3, 60],
      ['target', 1, 40],
    ]);
    expect(summary.bySeatAndPhase.map((entry) => [entry.seat, entry.phase, entry.medianMs])).toEqual([
      ['east', 'plan', 15],
      ['west', 'plan', 30],
      ['west', 'target', 40],
    ]);
    // The same records in another order give the same summary.
    expect(summarizeDecisionTimes([...watch.records].reverse())).toEqual(summary);
  });

  it('summarises nothing as zeros', () => {
    expect(summarizeDecisionTimes([])).toEqual({
      overall: { count: 0, totalMs: 0, meanMs: 0, medianMs: 0, maxMs: 0 },
      bySeat: [],
      byPhase: [],
      bySeatAndPhase: [],
      abandoned: 0,
    });
  });
});
