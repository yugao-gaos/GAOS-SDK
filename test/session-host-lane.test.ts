import { describe, expect, it } from 'vitest';
import { PROTOCOL_ID, PROTOCOL_VERSION, canonicalJson, makeTickId, type JsonValue } from '../src/protocol.js';
import { createTickRate, SUBMISSION_SIGNATURE_ALGORITHM, exportSubmissionPublicKey, generateSubmissionKeyPair,
  signSubmissionV1, submissionGenesisHashV1, submissionRosterHashV1, type SessionView, type TickReducer } from '../src/engine/index.js';
import { createMutableStateIsolation, createSessionKernel, rehydrateKernelFromCheckpoint, type SessionEvent } from '../src/session.js';
import { InMemorySessionEventStore, SessionKernelHost, type SessionHostReadContext } from '../src/session-host.js';

type State = { epoch: number; ticks: number; values: number[] };
interface View extends SessionView { epoch: number; ticks: number; values: number[] }
const initial = (): State => ({ epoch: 0, ticks: 0, values: [] });
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}
function setup() {
  const state = initial();
  const reducer: TickReducer<null, State, View> = {
    init: () => state,
    advance: (live) => { live.ticks++; live.values.push(live.epoch); return live; },
    view: (live) => ({ status: 'playing', participation: { mode: 'simultaneous', seats: ['one'] }, ...live }),
    replayMetrics: (live) => ({ actionsUsed: live.ticks }),
  };
  const inner = new InMemorySessionEventStore();
  const history: SessionEvent[] = [];
  const options = {
    sessionId: 'host-lane', game: { id: 'lane', version: '1', adapter: { id: 'lane', version: '1' } },
    levelId: 'one', level: null, seed: 1, seedPolicy: 'explicit' as const, seats: ['one'],
    cadence: { mode: 'ticks' as const, rate: createTickRate(20) }, hostTime: 'none' as const, reducer,
    commandToAction: (command: JsonValue) => ({ id: 'Action 1' as const, seat: 'one', payload: command }),
    applyControlTransition: (live: State, value: JsonValue) => {
      live.epoch = (value as { epoch: number }).epoch;
      return live;
    },
    stateIsolation: createMutableStateIsolation({
      capture: (live: State) => structuredClone(live),
      restore: (live: State, saved: State) => { Object.assign(live, structuredClone(saved)); },
    }),
    historyLookup: {
      gameplaySubmission: () => false,
      interestCommand: () => undefined,
      saltIdentity: () => undefined,
      controlTransition: (seat: string, id: string) => {
        const event = history.find((entry) => entry.kind === 'control-transition'
          && entry.participantId === seat && entry.controlId === id);
        return event?.kind === 'control-transition' ? event.canonicalControl : undefined;
      },
    },
  };
  const kernel = createSessionKernel(options);
  let persist = async (events: readonly SessionEvent[]) => { await inner.persist(events); history.push(...structuredClone(events)); };
  let publish = async () => undefined;
  const host = new SessionKernelHost(kernel, {
    load: () => inner.load(), persist: (events) => persist(events),
  }, () => publish());
  return { state, kernel, host, inner, options,
    persist: (callback: typeof persist) => { persist = callback; },
    publish: (callback: () => Promise<undefined>) => { publish = callback; },
  };
}
const submission = {
  protocol: PROTOCOL_ID, protocolVersion: PROTOCOL_VERSION, sessionId: 'host-lane',
  tickId: makeTickId('host-lane', 0), revision: 0, participantId: 'one', submissionId: 'first',
  command: { value: 1 },
};

describe('committed host reads, maintenance, and preflight', () => {
  it.each([false, true])('waits for mutable prepared persistence and observes commit/abort (fail=%s)', async (fail) => {
    const { host, state, persist, inner } = setup();
    const entered = deferred(); const release = deferred();
    persist(async (events) => {
      entered.resolve(); await release.promise;
      if (fail) throw new Error('persist failed');
      await inner.persist(events);
    });
    const advance = host.advance(0);
    const result = advance.then(() => 'committed', () => 'aborted');
    await entered.promise;
    expect(state.ticks).toBe(1); // The alias really is a prepared mutable state here.
    let read = false;
    const inspection = host.inspect((context) => { read = true; return context.checkpoint(); });
    await Promise.resolve();
    expect(read).toBe(false);
    release.resolve();
    expect(await result).toBe(fail ? 'aborted' : 'committed');
    expect((await inspection).reducerState).toMatchObject({ ticks: fail ? 0 : 1 });
    expect(state.ticks).toBe(fail ? 0 : 1);
  });

  it('reads committed snapshots despite a failing publisher without draining the outbox', async () => {
    const { host, publish, inner } = setup();
    publish(async () => { throw new Error('offline'); });
    await expect(host.advance(0)).rejects.toThrow('offline');
    const before = await inner.load();
    expect(await host.inspect((context) => context.snapshot('one'))).toMatchObject({ tick: 1 });
    expect(host.pendingPublicationBatches()).toBe(1);
    await host.maintenance(async (context) => {
      await Promise.resolve();
      expect(context.tick()).toBe(1);
    });
    publish(async () => undefined);
    await host.retryPublish();
    expect(host.pendingPublicationBatches()).toBe(0);
    expect(await inner.load()).toEqual(before);
  });

  it('holds the lane through checkpoint persistence and compaction, then rehydrates the queued tail', async () => {
    const { host, kernel, options } = setup();
    await host.control({ participantId: 'one', controlId: 'epoch1', control: { epoch: 1 } });
    const entered = deferred(); const persisted = deferred();
    let nextDone = false;
    const maintenance = host.maintenance(async (context) => {
      const checkpoint = context.checkpoint();
      const history = context.liveTranscript();
      entered.resolve(); await persisted.promise;
      context.compact(checkpoint, {
        checkpointDigest: checkpoint.integrityDigest,
        checkpointDurablyCommitted: true, historyDurablyCommitted: true,
      });
      expect(history.events.some((event) => event.kind === 'control-transition')).toBe(true);
      return checkpoint;
    });
    await entered.promise;
    const control = host.control({ participantId: 'one', controlId: 'epoch2', control: { epoch: 2 } }).then(() => { nextDone = true; });
    await Promise.resolve(); expect(nextDone).toBe(false);
    persisted.resolve();
    const checkpoint = await maintenance;
    await control;
    const tail = await host.inspect((context) => context.liveTranscript());
    const restored = rehydrateKernelFromCheckpoint({ ...options,
      reducer: { ...options.reducer, init: initial },
    }, checkpoint, tail.events);
    expect(restored.digest()).toBe(kernel.digest());
    expect(restored.observe('one')).toEqual(kernel.observe('one'));
  });

  it.each(['ingest', 'command', 'control'] as const)('rejects a queued stale epoch in %s before reducer/persist, then accepts current epoch', async (method) => {
    const { host, inner, state } = setup();
    const handoff = host.control({ participantId: 'one', controlId: 'handoff', control: { epoch: 1 } });
    const check = (epoch: number) => ({ beforePrepare: async (context: SessionHostReadContext<JsonValue, View, null>) => {
      await Promise.resolve();
      if (context.observe('one').epoch !== epoch) throw new Error('stale controller');
    } });
    const send = (epoch: number) => method === 'control'
      ? host.control({ participantId: 'one', controlId: 'new', control: { epoch: 2 } }, check(epoch))
      : host[method](submission, check(epoch));
    const stale = send(0);
    await expect(stale).rejects.toThrow('stale controller');
    await handoff;
    expect((await inner.load()).filter((event) => event.kind !== 'checkpoint')).toHaveLength(1);
    expect(state.epoch).toBe(1);
    await expect(send(1)).resolves.toMatchObject({ status: 'accepted' });
    expect(await host.inspect((context) => context.tick())).toBe(0);
  });

  it('freezes original command bytes while queued preflight is awaiting', async () => {
    const { host, inner } = setup();
    const entered = deferred(); const ready = deferred();
    const input = structuredClone(submission);
    const expected = canonicalJson(input.command);
    const receipt = host.ingest(input, { beforePrepare: async () => { entered.resolve(); await ready.promise; } });
    await entered.promise;
    input.command.value = 999;
    ready.resolve(); await receipt;
    expect((await inner.load()).find((event) => event.kind === 'intent-accepted')).toMatchObject({
      canonicalCommand: expected, command: { value: 1 },
    });
  });

  it('preserves and validates original signed submission bytes across awaited preflight', async () => {
    const { options } = setup();
    const pair = await generateSubmissionKeyPair();
    const seatKeys = [{ id: 'one', publicKey: await exportSubmissionPublicKey(pair.publicKey),
      alg: SUBMISSION_SIGNATURE_ALGORITHM, signingTier: { N: 10 } }];
    const kernel = createSessionKernel({ ...options, seatKeys,
      signaturePolicy: { scheme: 'gaos.submission.ed25519.v1' },
    });
    const store = new InMemorySessionEventStore();
    const host = new SessionKernelHost(kernel, store, async () => undefined);
    const envelope = { sessionId: options.sessionId, seat: 'one', submissionId: submission.submissionId,
      cursor: 0, tick: 0, clientTime: 1, command: submission.command,
      prevChainHash: submissionGenesisHashV1(options.sessionId, 'one', submissionRosterHashV1(seatKeys)),
    };
    const input = { ...structuredClone(submission), clientTime: envelope.clientTime,
      prevChainHash: envelope.prevChainHash, sig: await signSubmissionV1(pair.privateKey, envelope) };
    const original = structuredClone(input);
    const entered = deferred(); const ready = deferred();
    const pending = host.ingest(input, { beforePrepare: async () => { entered.resolve(); await ready.promise; } });
    await entered.promise;
    input.command.value = 99;
    input.sig = 'modified-after-enqueue';
    ready.resolve();
    await expect(pending).resolves.toMatchObject({ status: 'accepted' });
    expect((await store.load()).find((event) => event.kind === 'intent-accepted')).toMatchObject({
      participantId: original.participantId, submissionId: original.submissionId,
      command: original.command, canonicalCommand: canonicalJson(original.command),
      sig: original.sig, clientTime: original.clientTime, prevChainHash: original.prevChainHash,
    });
  });

  it('copies results, expires escaped contexts, and rejects synchronous host reentry without poisoning the lane', async () => {
    const { host, state } = setup();
    let escaped!: SessionHostReadContext<JsonValue, View, null>;
    const copy = await host.inspect((context) => { escaped = context; return state; });
    copy.values.push(123);
    expect(state.values).toEqual([]);
    expect(() => escaped.tick()).toThrow('expired');
    await expect(host.maintenance(() => host.advance(0))).rejects.toThrow('must not reenter');
    await expect(host.inspect(async () => 1)).rejects.toThrow('must be synchronous');
    await expect(host.inspect((context) => context)).rejects.toThrow();
    await expect(host.advance(0)).resolves.toMatchObject({ resolutions: 1 });
  });
});
