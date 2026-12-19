import { describe, expect, it, vi } from 'vitest';
import type { SessionView, SubmittedAction, TickReducer } from '../src/engine/contracts.js';
import {
  InMemoryMatchResultStore,
  InMemorySubmissionStore,
  MatchResultError,
  MatchResults,
  ResultSubmitter,
  createSpectatorCapture,
  matchDigest,
  requireVerifiedMatch,
  retryDelay,
  spectatorViewAt,
  tickStep,
  verifyMatch,
  type MatchBinding,
  type MatchRecording,
  type MatchReplayer,
} from '../src/match-results.js';

/* A small race: seats add points in turn; the first to reach the target wins. */
interface RaceState {
  seed: number;
  target: number;
  totals: Record<string, number>;
  winner?: string;
  events: { seq: number; seat: string; add: number }[];
}
interface RaceInput { seat: string; add: number }
interface RaceRecording extends MatchRecording<RaceInput> {
  target: number;
  seed: number;
}

const SEATS = ['north', 'east', 'south', 'west'];

function openRace(target: number, seed: number): RaceState {
  return { seed, target, totals: { north: 0, east: 0 }, events: [] };
}

function play(state: RaceState, input: RaceInput): RaceState {
  if (!(input.seat in state.totals)) throw new Error(`no seat ${input.seat}`);
  if (!Number.isSafeInteger(input.add) || input.add < 1 || input.add > 3) throw new Error('add 1 to 3');
  const totals = { ...state.totals, [input.seat]: state.totals[input.seat]! + input.add };
  return {
    ...state,
    totals,
    ...(totals[input.seat]! >= state.target ? { winner: input.seat } : {}),
    events: [...state.events, { seq: state.events.length, seat: input.seat, add: input.add }],
  };
}

function finalOf(target: number, seed: number, inputs: RaceInput[]): RaceState {
  return inputs.reduce(play, openRace(target, seed));
}

function recordingOf(inputs: RaceInput[], target = 5, seed = 7): RaceRecording {
  return { inputs, target, seed, finalDigest: matchDigest(finalOf(target, seed, inputs)) };
}

const winning: RaceInput[] = [
  { seat: 'north', add: 3 },
  { seat: 'east', add: 1 },
  { seat: 'north', add: 2 },
];

function replayer(extra: Partial<MatchReplayer<RaceRecording, RaceState, RaceInput, string, { highlight: number }>> = {}):
MatchReplayer<RaceRecording, RaceState, RaceInput, string, { highlight: number }> {
  return {
    open: (recording) => openRace(recording.target, recording.seed),
    step: (state, input) => play(state, input),
    outcome: (state) => state.winner,
    ...extra,
  };
}

const owners = { north: 'player-1', east: 'player-2' };

async function boundService(options: { maxInputs?: number } = {}) {
  const store = new InMemoryMatchResultStore<string, { highlight: number }>();
  const results = new MatchResults(store, replayer(), options);
  const binding = await results.bind({
    matchId: 'match-1', roomId: 'room-1', owners, seats: SEATS, opening: openRace(5, 7),
  });
  return { store, results, binding };
}

describe('matchDigest', () => {
  it('is a stable SHA-256 hex digest and honours a custom serializer', () => {
    const digest = matchDigest({ a: 1 });
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(matchDigest({ a: 1 })).toBe(digest);
    expect(matchDigest({ a: 2 })).not.toBe(digest);
    expect(matchDigest({ b: 1, a: 2 }, () => 'same')).toBe(matchDigest({ c: 3 }, () => 'same'));
  });
});

describe('binding', () => {
  it('stores owned seats and the opening digest, and repeats idempotently', async () => {
    const { results, binding } = await boundService();
    expect(binding).toEqual({
      matchId: 'match-1', roomId: 'room-1', owners, opening: matchDigest(openRace(5, 7)),
    });
    const again = await results.bind({
      matchId: 'match-1', roomId: 'room-1', owners: { east: 'player-2', north: 'player-1' }, seats: SEATS,
      opening: openRace(5, 7),
    });
    expect(again).toEqual(binding);
  });

  it('refuses a second binding with another room, roster or opening', async () => {
    const { results } = await boundService();
    const base = { matchId: 'match-1', roomId: 'room-1', owners, seats: SEATS, opening: openRace(5, 7) };
    for (const change of [
      { roomId: 'room-2' },
      { owners: { north: 'player-1', east: 'player-3' } },
      { opening: openRace(6, 7) },
    ]) {
      await expect(results.bind({ ...base, ...change })).rejects.toMatchObject({
        code: 'binding-conflict', retryable: false,
      });
    }
  });

  it('validates ids and seat owners', async () => {
    const results = new MatchResults(new InMemoryMatchResultStore<string, { highlight: number }>(), replayer());
    const base = { matchId: 'm', roomId: 'r', owners, seats: SEATS, opening: openRace(5, 7) };
    await expect(results.bind({ ...base, matchId: '' })).rejects.toMatchObject({ code: 'invalid-binding' });
    await expect(results.bind({ ...base, roomId: 'x'.repeat(257) })).rejects.toMatchObject({ code: 'invalid-binding' });
    await expect(results.bind({ ...base, owners: {} })).rejects.toMatchObject({ code: 'invalid-binding' });
    await expect(results.bind({ ...base, owners: { north: 'a', east: 'a' } })).rejects.toThrow(/own player/);
    await expect(results.bind({ ...base, owners: { centre: 'a' } })).rejects.toThrow(/not at this table/);
  });
});

describe('verifyMatch', () => {
  const binding: MatchBinding = {
    matchId: 'm', roomId: 'r', owners, opening: matchDigest(openRace(5, 7)),
  };

  it('verifies a recording and reports digests, outcome and step count', async () => {
    const verdict = await verifyMatch(binding, recordingOf(winning), replayer());
    expect(verdict).toEqual({
      status: 'verified',
      matchId: 'm',
      roomId: 'r',
      opening: binding.opening,
      final: matchDigest(finalOf(5, 7, winning)),
      outcome: 'north',
      steps: 3,
    });
  });

  it('rejects a recording whose opening differs from the binding', async () => {
    const verdict = await verifyMatch(binding, recordingOf(winning, 5, 8), replayer());
    expect(verdict).toMatchObject({ status: 'rejected', reasons: ['opening state does not match the bound opening'] });
  });

  it('rejects a claimed final digest that the replay does not reproduce', async () => {
    const verdict = await verifyMatch(binding, { ...recordingOf(winning), finalDigest: 'f'.repeat(64) }, replayer());
    expect(verdict).toMatchObject({
      status: 'rejected', reasons: ['final state does not match the recorded final digest'],
    });
  });

  it('rejects a match that never ends and inputs after the end', async () => {
    const unfinished = winning.slice(0, 2);
    expect(await verifyMatch(binding, recordingOf(unfinished), replayer()))
      .toMatchObject({ status: 'rejected', reasons: ['the replayed match has no outcome'] });
    const extra = [...winning, { seat: 'east', add: 1 }];
    expect(await verifyMatch(binding, { ...recordingOf(winning), inputs: extra }, replayer()))
      .toMatchObject({ status: 'rejected', reasons: ['input 3 follows the end of the match'] });
  });

  it('rejects inputs the rules refuse and errors thrown while opening', async () => {
    const refused = [{ seat: 'north', add: 9 }];
    expect(await verifyMatch(binding, { ...recordingOf(winning), inputs: refused }, replayer()))
      .toMatchObject({ status: 'rejected', reasons: ['input 0 was refused on replay: add 1 to 3'] });
    const broken = replayer({ open: () => { throw new Error('unknown version'); } });
    expect(await verifyMatch(binding, recordingOf(winning), broken))
      .toMatchObject({ status: 'rejected', reasons: ['replay failed: unknown version'] });
  });

  it('rejects malformed recordings and recordings over the input limit', async () => {
    expect(await verifyMatch(binding, { inputs: 'x' } as never, replayer()))
      .toMatchObject({ reasons: ['recording inputs must be an array'] });
    expect(await verifyMatch(binding, { ...recordingOf(winning), finalDigest: '' }, replayer()))
      .toMatchObject({ reasons: ['recording finalDigest must be a non-empty string'] });
    expect(await verifyMatch(binding, recordingOf(winning), replayer(), { maxInputs: 2 }))
      .toMatchObject({ reasons: ['recording has 3 inputs, more than 2'] });
    expect(await verifyMatch(binding, recordingOf(winning), replayer(), { maxInputs: 3 }))
      .toMatchObject({ status: 'verified' });
  });

  it('uses the product digest for both opening and final states', async () => {
    const digest = (state: RaceState) => `d:${state.target}:${state.events.length}:${state.winner ?? ''}`;
    const custom = replayer({ digest });
    const verdict = await verifyMatch(
      { ...binding, opening: 'd:5:0:' },
      { ...recordingOf(winning), finalDigest: 'd:5:3:north' },
      custom,
    );
    expect(verdict).toMatchObject({ status: 'verified', opening: 'd:5:0:', final: 'd:5:3:north' });
  });

  it('feeds a fresh observer each step in order and stores its details', async () => {
    const seen: number[][] = [];
    const custom = replayer({
      spectator: (state) => ({ totals: state.totals }),
      observer: () => {
        let best = 0;
        return {
          step: ({ index, before, after, frame }) => {
            seen.push([index, before.events.length, after.events.length, frame ?? -1]);
            best = Math.max(best, after.events.at(-1)!.add);
          },
          finish: (final, context) => {
            expect(final.winner).toBe('north');
            expect(context.steps).toBe(3);
            expect(context.spectator?.frames).toHaveLength(4);
            return { highlight: best };
          },
        };
      },
    });
    const verdict = await verifyMatch(binding, recordingOf(winning), custom);
    expect(seen).toEqual([[0, 0, 1, 1], [1, 1, 2, 2], [2, 2, 3, 3]]);
    expect(verdict).toMatchObject({ status: 'verified', details: { highlight: 3 } });
    await verifyMatch(binding, recordingOf(winning), custom);
    expect(seen).toHaveLength(6);
  });

  it('captures a spectator replay that leaves hidden fields out', async () => {
    const custom = replayer({
      spectator: ({ seed: _seed, events: _events, ...visible }) => visible,
      spectatorEvents: (state, previous) => state.events.slice(previous?.events.length ?? 0),
    });
    const verdict = await verifyMatch(binding, recordingOf(winning), custom);
    if (verdict.status !== 'verified') throw new Error('expected a verified match');
    const replay = verdict.spectator!;
    expect(replay.version).toBe(1);
    expect(JSON.stringify(replay)).not.toContain('seed');
    expect(replay.frames[0]).toEqual({ fields: { target: 5, totals: { north: 0, east: 0 } }, removed: [], events: [] });
    expect(replay.frames[1]).toEqual({
      fields: { totals: { north: 3, east: 0 } }, removed: [], events: [{ seq: 0, seat: 'north', add: 3 }],
    });
    expect(spectatorViewAt(replay, 3)).toEqual({
      view: { target: 5, totals: { north: 5, east: 1 }, winner: 'north' },
      events: [{ seq: 2, seat: 'north', add: 2 }],
    });
  });

  it('advances GAOS reducers one tick per input through tickStep', async () => {
    interface Count { value: number }
    const reducer: TickReducer<null, Count, SessionView> = {
      init: () => ({ value: 0 }),
      view: (state) => ({ status: state.value >= 2 ? 'won' : 'playing' }),
      advance: (state, inputs) => ({ value: state.value + inputs.length }),
    };
    const step = tickStep(reducer);
    const inputs: SubmittedAction[] = [{ id: 'Action 1' }, { id: 'Action 1' }];
    const verdict = await verifyMatch(
      { ...binding, opening: matchDigest({ value: 0 }) },
      { inputs, finalDigest: matchDigest({ value: 2 }) },
      {
        open: () => reducer.init(null, 0),
        step,
        outcome: (state) => (reducer.view(state).status === 'playing' ? undefined : reducer.view(state).status),
      },
    );
    expect(verdict).toMatchObject({ status: 'verified', outcome: 'won', steps: 2 });
  });
});

describe('spectator capture', () => {
  it('records removed fields, skips undefined and refuses frames after finishing', () => {
    const capture = createSpectatorCapture((state: { a?: number; b?: number }) => state);
    expect(capture.take({ a: 1, b: 2 })).toBe(0);
    expect(capture.take({ a: 1 })).toBe(1);
    expect(capture.take({ a: 1, b: undefined })).toBe(2);
    const replay = capture.finish();
    expect(replay.frames[1]).toEqual({ fields: {}, removed: ['b'], events: [] });
    expect(replay.frames[2]).toEqual({ fields: {}, removed: [], events: [] });
    expect(() => capture.take({ a: 2 })).toThrow(/finished/);
    expect(spectatorViewAt(replay, 1).view).toEqual({ a: 1 });
    expect(() => spectatorViewAt(replay, 3)).toThrow(RangeError);
    expect(() => spectatorViewAt(replay, -1)).toThrow(RangeError);
  });

  it('copies frames so later changes to the view do not alter them', () => {
    const shared = { list: [1] };
    const capture = createSpectatorCapture((state: { list: number[] }) => state);
    capture.take(shared);
    shared.list.push(2);
    expect(capture.finish().frames[0]!.fields).toEqual({ list: [1] });
  });
});

describe('MatchResults.finish', () => {
  it('stores a verified result once and returns it again on a repeat', async () => {
    const { results, store } = await boundService();
    const record = vi.spyOn(store, 'record');
    const first = await results.finish('match-1', 'room-1', recordingOf(winning));
    expect(first).toMatchObject({ matchId: 'match-1', outcome: 'north', steps: 3 });
    expect(first).not.toHaveProperty('status');
    const second = await results.finish('match-1', 'room-1', recordingOf(winning));
    expect(second).toEqual(first);
    expect(record).toHaveBeenCalledTimes(2);
    expect(await results.result('match-1')).toEqual(first);
  });

  it('refuses an unbound match as retryable and another room as permanent', async () => {
    const { results } = await boundService();
    await expect(results.finish('match-2', 'room-1', recordingOf(winning)))
      .rejects.toMatchObject({ code: 'unbound', retryable: true });
    await expect(results.finish('match-1', 'room-2', recordingOf(winning)))
      .rejects.toMatchObject({ code: 'room-mismatch', retryable: false });
  });

  it('throws a permanent rejection with reasons and stores nothing', async () => {
    const { results } = await boundService();
    const error = await results.finish('match-1', 'room-1', { ...recordingOf(winning), finalDigest: 'x' })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(MatchResultError);
    expect(error).toMatchObject({
      code: 'rejected', retryable: false, reasons: ['final state does not match the recorded final digest'],
    });
    expect(await results.result('match-1')).toBeUndefined();
  });

  it('refuses a second, different result for the same match', async () => {
    const { results } = await boundService();
    await results.finish('match-1', 'room-1', recordingOf(winning));
    const other = [{ seat: 'east', add: 3 }, { seat: 'east', add: 3 }];
    await expect(results.finish('match-1', 'room-1', recordingOf(other)))
      .rejects.toMatchObject({ code: 'result-conflict', retryable: false });
    expect((await results.result('match-1'))?.outcome).toBe('north');
  });

  it('verify() replays without storing', async () => {
    const { results } = await boundService();
    expect(await results.verify('match-1', 'room-1', recordingOf(winning))).toMatchObject({ status: 'verified' });
    expect(await results.result('match-1')).toBeUndefined();
  });

  it('applies the input limit given to the service', async () => {
    const { results } = await boundService({ maxInputs: 1 });
    await expect(results.finish('match-1', 'room-1', recordingOf(winning)))
      .rejects.toMatchObject({ code: 'rejected', reasons: ['recording has 3 inputs, more than 1'] });
  });
});

describe('settlement gate', () => {
  it('refuses to settle before a verified result exists', async () => {
    const { results } = await boundService();
    const settle = vi.fn();
    await expect(results.settle('match-1', settle)).rejects.toMatchObject({ code: 'unverified', retryable: true });
    await expect(results.settle('missing', settle)).rejects.toMatchObject({ code: 'unverified' });
    expect(settle).not.toHaveBeenCalled();
  });

  it('settles once verified, naming the player seat', async () => {
    const { results } = await boundService();
    await results.finish('match-1', 'room-1', recordingOf(winning));
    const granted = await results.settle('match-1', ({ result, seat }) => `${seat}:${result.outcome}`, {
      player: 'player-2',
    });
    expect(granted).toBe('east:north');
  });

  it('refuses players without a seat and results the product does not accept', async () => {
    const { results, store } = await boundService();
    await results.finish('match-1', 'room-1', recordingOf(winning));
    await expect(results.settle('match-1', () => 1, { player: 'player-9' }))
      .rejects.toMatchObject({ code: 'not-seated', retryable: false });
    await expect(results.settle('match-1', () => 1, { accept: (result) => result.outcome === 'east' }))
      .rejects.toMatchObject({ code: 'not-accepted' });
    await expect(requireVerifiedMatch(store, 'match-1', { accept: (result) => result.outcome === 'north' }))
      .resolves.toMatchObject({ binding: { roomId: 'room-1' }, result: { outcome: 'north' } });
  });

  it('refuses a stored result that does not belong to the binding', async () => {
    const store = new InMemoryMatchResultStore<string>();
    await store.bind({ matchId: 'm', roomId: 'r', owners, opening: 'a' });
    await store.record({ matchId: 'm', roomId: 'other', opening: 'a', final: 'b', outcome: 'x', steps: 1 });
    await expect(requireVerifiedMatch(store, 'm')).rejects.toMatchObject({ code: 'result-conflict' });
  });
});

describe('retryDelay', () => {
  it('grows by the factor up to the cap', () => {
    expect([1, 2, 3, 4, 10].map((n) => retryDelay({}, n))).toEqual([30_000, 60_000, 120_000, 240_000, 900_000]);
    expect(retryDelay({ initialDelayMs: 100, factor: 1 }, 5)).toBe(100);
  });

  it('rejects invalid policies and failure counts', () => {
    expect(() => retryDelay({ factor: 0.5 }, 1)).toThrow(RangeError);
    expect(() => retryDelay({ initialDelayMs: -1 }, 1)).toThrow(RangeError);
    expect(() => retryDelay({ maxDelayMs: 10 }, 1)).toThrow(RangeError);
    expect(() => retryDelay({}, 0)).toThrow(RangeError);
  });
});

describe('ResultSubmitter', () => {
  function setup(submit: () => Promise<string>, extra: { maxAttempts?: number } = {}) {
    let now = 1_000;
    const store = new InMemorySubmissionStore<string>();
    const schedule = vi.fn();
    const submitter = new ResultSubmitter<string>({
      key: 'finish', store, submit, schedule, now: () => now,
      retry: { initialDelayMs: 10, factor: 2, maxDelayMs: 100, ...extra },
    });
    return { submitter, store, schedule, advance: (ms: number) => { now += ms; } };
  }

  it('submits once and never again after success', async () => {
    const submit = vi.fn(async () => 'receipt-1');
    const { submitter, schedule } = setup(submit);
    expect(await submitter.run()).toEqual({ status: 'submitted', receipt: 'receipt-1', attempts: 1, repeated: false });
    expect(await submitter.run()).toEqual({ status: 'submitted', receipt: 'receipt-1', attempts: 1, repeated: true });
    expect(submit).toHaveBeenCalledTimes(1);
    expect(schedule).not.toHaveBeenCalled();
    expect(await submitter.record()).toMatchObject({ status: 'submitted', submittedAt: 1_000 });
  });

  it('stores failures, schedules backed-off retries and then succeeds', async () => {
    let calls = 0;
    const { submitter, schedule, advance } = setup(async () => {
      calls += 1;
      if (calls < 3) throw new Error(`down ${calls}`);
      return 'ok';
    });
    expect(await submitter.run()).toEqual({ status: 'retrying', attempts: 1, nextAttemptAt: 1_010, error: 'down 1' });
    advance(10);
    expect(await submitter.run()).toEqual({ status: 'retrying', attempts: 2, nextAttemptAt: 1_030, error: 'down 2' });
    expect(schedule.mock.calls).toEqual([[1_010], [1_030]]);
    expect(await submitter.record()).toMatchObject({ status: 'pending', attempts: 2, lastError: 'down 2' });
    advance(20);
    expect(await submitter.run()).toMatchObject({ status: 'submitted', receipt: 'ok', attempts: 3 });
  });

  it('stops on a permanent error without scheduling', async () => {
    const { submitter, schedule } = setup(async () => {
      throw new MatchResultError('rejected', 'bad recording');
    });
    expect(await submitter.run()).toEqual({ status: 'failed', attempts: 1, error: 'bad recording' });
    expect(await submitter.run()).toEqual({ status: 'failed', attempts: 1, error: 'bad recording' });
    expect(schedule).not.toHaveBeenCalled();
  });

  it('retries retryable result errors and gives up after maxAttempts', async () => {
    const submit = vi.fn(async (): Promise<string> => {
      throw new MatchResultError('unbound', 'not bound yet', { retryable: true });
    });
    const { submitter } = setup(submit, { maxAttempts: 2 });
    expect(await submitter.run()).toMatchObject({ status: 'retrying', attempts: 1 });
    expect(await submitter.run()).toMatchObject({ status: 'failed', attempts: 2 });
    expect(await submitter.run()).toMatchObject({ status: 'failed' });
    expect(submit).toHaveBeenCalledTimes(2);
  });

  it('shares one attempt between concurrent calls', async () => {
    let release!: (value: string) => void;
    const submit = vi.fn(() => new Promise<string>((resolve) => { release = resolve; }));
    const { submitter } = setup(submit);
    const first = submitter.run();
    const second = submitter.run();
    await Promise.resolve();
    await Promise.resolve();
    release('done');
    expect(await first).toEqual(await second);
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it('keeps independent hand-overs under separate keys and truncates long errors', async () => {
    const store = new InMemorySubmissionStore<string>();
    const bind = new ResultSubmitter<string>({ key: 'bind', store, submit: async () => 'bound' });
    const finish = new ResultSubmitter<string>({
      key: 'finish', store, submit: async () => { throw new Error('x'.repeat(2_000)); }, now: () => 0,
    });
    await bind.run();
    const outcome = await finish.run();
    expect(outcome.status).toBe('retrying');
    expect(outcome.status === 'retrying' && outcome.error.length).toBe(500);
    expect(store.get('bind')).toMatchObject({ status: 'submitted' });
    expect(store.get('finish')).toMatchObject({ status: 'pending', nextAttemptAt: 30_000 });
  });

  it('validates its options', () => {
    const store = new InMemorySubmissionStore();
    expect(() => new ResultSubmitter({ key: '', store, submit: async () => 1 })).toThrow(TypeError);
    expect(() => new ResultSubmitter({ key: 'k', store, submit: async () => 1, retry: { factor: 0 } }))
      .toThrow(RangeError);
  });
});

describe('end to end', () => {
  it('binds, hands the recording over with a retry, verifies and settles', async () => {
    const store = new InMemoryMatchResultStore<string, { highlight: number }>();
    const service = new MatchResults(store, replayer());
    const rooms = new InMemorySubmissionStore<unknown>();
    const bind = new ResultSubmitter({
      key: 'bind', store: rooms,
      submit: () => service.bind({ matchId: 'm', roomId: 'r', owners, seats: SEATS, opening: openRace(5, 7) }),
    });
    const finish = new ResultSubmitter({
      key: 'finish', store: rooms, now: () => 0,
      submit: () => service.finish('m', 'r', recordingOf(winning)),
    });
    expect(await finish.run()).toMatchObject({ status: 'retrying', error: 'Match m is not bound to a room.' });
    expect(await bind.run()).toMatchObject({ status: 'submitted' });
    expect(await finish.run()).toMatchObject({ status: 'submitted', attempts: 2 });
    expect(await service.settle('m', ({ result }) => result.outcome, { player: 'player-1' })).toBe('north');
  });
});
