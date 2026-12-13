import { describe, expect, it } from 'vitest';
import { createTickRate, type SessionView, type TickReducer } from '../src/engine/index.js';
import { createMutableStateIsolation, createSessionKernel } from '../src/session.js';
import { InMemorySessionEventStore, SessionKernelHost } from '../src/session-host.js';

type State = { tick: number; components: number[]; rules: { executions: number }; queue: string[]; rng: number };
const initial = (): State => ({ tick: 0, components: [], rules: { executions: 0 }, queue: [], rng: 7 });
function setup() {
  const state = initial();
  let reducerFails = false;
  const reducer: TickReducer<null, State, SessionView> = {
    init: () => state,
    advance: (live) => {
      live.components.push(1);
      live.rules.executions++;
      live.queue.push('scheduled');
      live.rng++;
      if (reducerFails) throw new Error('system failed before tick');
      live.tick++;
      return live;
    },
    view: (live) => ({ status: 'playing', participation: { mode: 'simultaneous', seats: ['one'] }, tick: live.tick }),
    replayMetrics: (live) => ({ actionsUsed: live.tick }),
  };
  const kernel = createSessionKernel({
    sessionId: 'mutable-conformance',
    game: { id: 'mutable', version: '1', adapter: { id: 'mutable', version: '1' } },
    levelId: 'one', level: null, seed: 7, seedPolicy: 'explicit', seats: ['one'],
    cadence: { mode: 'ticks', rate: createTickRate(20) }, hostTime: 'none', reducer,
    commandToAction: () => ({ id: 'noop' }),
    stateIsolation: createMutableStateIsolation({
      capture: structuredClone,
      restore: (live: State, snapshot: State) => Object.assign(live, structuredClone(snapshot)),
    }),
  });
  return { state, kernel, fail: () => { reducerFails = true; } };
}

describe('mutable state isolation conformance', () => {
  it('restores mutation before tick advancement and keeps the last published observation', () => {
    const { state, kernel, fail } = setup();
    fail();
    expect(() => kernel.prepareAdvance(1)).toThrow(/system failed/);
    expect(state).toEqual(initial());
    expect(kernel.cursor()).toBe(0);
    expect(kernel.observe('one')).toMatchObject({ tick: 0 });
  });

  it('aborts a prepared transition exactly once and allows a clean retry', () => {
    const { state, kernel } = setup();
    const prepared = kernel.prepareAdvance(0);
    expect(state.rules.executions).toBe(1);
    expect(kernel.observe('one')).toMatchObject({ tick: 0 });
    kernel.abort(prepared);
    kernel.abort(prepared);
    expect(state).toEqual(initial());
    kernel.commit(kernel.prepareAdvance(0));
    expect(state.tick).toBe(1);
    expect(state.rules.executions).toBe(1);
  });

  it('rolls back durable persistence failure and serializes the retry without double execution', async () => {
    const { state, kernel } = setup();
    const store = new InMemorySessionEventStore();
    let fail = true;
    const published: unknown[] = [];
    const host = new SessionKernelHost(kernel, {
      load: () => store.load(),
      persist: async (events) => {
        if (fail) throw new Error('storage unavailable');
        await store.persist(events);
      },
    }, async (deltas) => { published.push(deltas); });
    await expect(host.advance(0)).rejects.toThrow('storage unavailable');
    expect(state).toEqual(initial());
    expect(published).toEqual([]);
    fail = false;
    await Promise.all([host.advance(0), host.advance(1)]);
    expect(state.tick).toBe(2);
    expect(state.rules.executions).toBe(2);
    expect(state.components).toEqual([1, 1]);
    expect(published).toHaveLength(2);
  });
});
