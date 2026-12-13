import { describe, expect, it } from 'vitest';
import { RollbackTimeline, resimulate, type RollbackInput, type SessionView, type TickReducer } from '../src/engine/index.js';

type State = { tick: number; values: string[]; rules: { count: number }; queue: string[] };
const initial = (): State => ({ tick: 0, values: [], rules: { count: 0 }, queue: [] });
const reducer: TickReducer<null, State, SessionView> = {
  init: initial,
  advance: (state, actions) => {
    for (const action of actions) {
      state.values.push(`${action.seat}:${action.id}`);
      state.rules.count++;
      if (action.id === 'fail') { state.queue.push('leaked'); throw new Error('reducer failed before tick'); }
    }
    state.tick++;
    return state;
  },
  view: () => ({ status: 'playing' }),
  replayMetrics: (state) => ({ actionsUsed: state.rules.count }),
};
const input = (id: string, tick: number, seat = 'a', sequence = 0): RollbackInput => ({ id, tick, seat, sequence, actions: [{ id }] });
function setup(retention = 4) {
  const state = initial();
  const released: State[] = [];
  const timeline = new RollbackTimeline({
    state, reducer, capture: (live: State) => structuredClone(live),
    restore: (live, snapshot) => Object.assign(live, structuredClone(snapshot)),
    release: (snapshot) => { released.push(snapshot); },
    maxRollbackTicks: retention,
  });
  return { state, timeline, released };
}

describe('RollbackTimeline', () => {
  it('keeps retained payloads immutable even when a product reducer mutates its input', () => {
    const state = initial();
    const mutatingReducer: typeof reducer = {
      ...reducer,
      advance: (state, actions) => {
        for (const action of actions) {
          const payload = action.payload as { values: number[] };
          state.rules.count += payload.values.shift() ?? 0;
        }
        state.tick++;
        return state;
      },
    };
    const timeline = new RollbackTimeline({
      state, reducer: mutatingReducer, capture: (live: State) => structuredClone(live),
      restore: (live, snapshot) => Object.assign(live, structuredClone(snapshot)),
    });
    const payloadInput = { ...input('one', 0), actions: [{ id: 'one', payload: { values: [3] } }] };
    timeline.submit(payloadInput);
    timeline.advanceThrough(0);
    expect(timeline.inputs()[0]!.actions[0]!.payload).toEqual({ values: [3] });
    timeline.submit({ ...input('two', 0, 'b'), actions: [{ id: 'two', payload: { values: [5] } }] });
    expect(state.rules.count).toBe(8);
  });

  it('rejects contradictory action seats before retaining an unplayable input', () => {
    const { state, timeline } = setup();
    expect(() => timeline.submit({ ...input('bad', 0), actions: [{ id: 'bad', seat: 'b' }] }))
      .toThrow(/contradicts lockstep envelope/);
    expect(timeline.inputs()).toEqual([]);
    timeline.submit(input('good', 0));
    timeline.advanceThrough(0);
    expect(state.values).toEqual(['a:good']);
  });

  it('canonicalizes out-of-order inputs and corrects late input using the replay fold', () => {
    const { state, timeline } = setup();
    timeline.submit(input('b0', 0, 'b'));
    timeline.submit(input('a2', 0, 'a', 2));
    timeline.advanceThrough(2);
    expect(timeline.submit(input('a1', 0, 'a', 1))).toMatchObject({ status: 'resimulated', fromTick: 0, nextTick: 3 });
    expect(state.values).toEqual(['a:a1', 'a:a2', 'b:b0']);
    const replay = resimulate(reducer, initial(), timeline.inputs(), { throughTick: 2 });
    expect(state).toEqual(replay);
    expect(state.tick).toBe(3);
  });

  it('deduplicates stable identities and rejects changed retries without effects', () => {
    const { state, timeline } = setup();
    timeline.submit(input('one', 0));
    timeline.advanceThrough(0);
    expect(timeline.submit(input('one', 0)).status).toBe('duplicate');
    expect(() => timeline.submit(input('one', 1))).toThrow(/reused/);
    expect(state.values).toEqual(['a:one']);
    expect(timeline.inputs()).toHaveLength(1);
  });

  it('retains a bounded rollback horizon and reports expired input as a resync', () => {
    const { timeline, released } = setup(2);
    timeline.submit(input('old', 0));
    timeline.advanceThrough(5);
    expect(timeline.retentionFloor).toBe(4);
    expect(timeline.inputs()).toEqual([]);
    expect(timeline.submit(input('late', 3)).status).toBe('resync_required');
    expect(timeline.submit(input('boundary', 4)).status).toBe('resimulated');
    expect(released.length).toBeGreaterThan(0);
    expect(() => timeline.submit(input('too-future', 67))).toThrow(/maxFutureTicks/);
  });

  it('restores mutations and input history if late resimulation throws', () => {
    const { state, timeline } = setup();
    timeline.submit(input('good', 1));
    timeline.advanceThrough(2);
    const before = structuredClone(state);
    expect(() => timeline.submit(input('fail', 0))).toThrow(/before tick/);
    expect(state).toEqual(before);
    expect(timeline.nextTick).toBe(3);
    expect(timeline.inputs().map(({ id }) => id)).toEqual(['good']);
    expect(timeline.submit(input('retry', 0)).status).toBe('resimulated');
    expect(state.values).toEqual(['a:retry', 'a:good']);
  });

  it('restores a failed live batch including prior ticks in the same advance', () => {
    const { state, timeline } = setup();
    timeline.submit(input('good', 0));
    timeline.submit(input('fail', 1));
    expect(() => timeline.advanceThrough(2)).toThrow(/before tick/);
    expect(state).toEqual(initial());
    expect(timeline.nextTick).toBe(0);
    expect(timeline.inputs()).toHaveLength(2);
  });

  it('resets history to an externally restored snapshot and detaches input payloads', () => {
    const { state, timeline } = setup();
    const mutable = input('one', 0);
    timeline.submit(mutable);
    mutable.actions[0]!.id = 'tampered';
    timeline.advanceThrough(0);
    expect(state.values).toEqual(['a:one']);
    state.tick = 10;
    timeline.reset(10);
    expect(timeline.inputs()).toEqual([]);
    expect(timeline.nextTick).toBe(10);
    expect(timeline.submit(input('old', 9)).status).toBe('resync_required');
    timeline.advanceThrough(10);
    expect(state.tick).toBe(11);
  });
});
