import { describe, expect, it } from 'vitest';
import { PROTOCOL_ID, PROTOCOL_VERSION, canonicalJson, makeTickId, type JsonValue } from '../src/protocol.js';
import { COMMITMENT_SCHEME, bytesToHex, sha256, createCommitmentHash, createTickRate, type SessionView, type SubmittedAction, type TickReducer } from '../src/engine/index.js';
import { PredictionSession, createSessionKernel, rehydrateKernel, rehydrateKernelFromCheckpoint, type ObservationDelta } from '../src/session.js';
import { InMemorySessionEventStore, SessionKernelHost } from '../src/session-host.js';

type State = { ticks: number };
interface View extends SessionView { ticks: number }
const reducer: TickReducer<null, State, View> = {
  init: () => ({ ticks: 0 }),
  advance: (state) => ({ ticks: state.ticks + 1 }),
  view: ({ ticks }) => ({ status: 'playing', ticks, participation: { mode: 'simultaneous', seats: ['one'] } }),
  replayMetrics: ({ ticks }) => ({ actionsUsed: ticks }),
};
const options = {
  sessionId: 'continuity', game: { id: 'continuity', version: '1', adapter: { id: 'continuity', version: '1' } },
  levelId: 'one', level: null, seed: 1, seedPolicy: 'explicit' as const,
  seats: ['one'], cadence: { mode: 'ticks' as const, rate: createTickRate(20) }, hostTime: 'none' as const,
  reducer, commandToAction: (command: JsonValue) => command as unknown as SubmittedAction,
};
function setup() {
  const kernel = createSessionKernel(options);
  const delivered: ObservationDelta<View>[] = [];
  const store = new InMemorySessionEventStore();
  let fail = false;
  const host = new SessionKernelHost(kernel, {
    load: () => store.load(),
    persist: async (events) => {
      if (fail) throw new Error('persist failed');
      await store.persist(events);
    },
  }, async (deltas) => { delivered.push(...deltas); });
  const prediction = new PredictionSession<JsonValue, View>({ applyPending: (view) => view });
  prediction.reconcile(kernel.snapshot('one'));
  const submit = (submissionId: string, command: JsonValue) => host.ingest({
    protocol: PROTOCOL_ID, protocolVersion: PROTOCOL_VERSION, sessionId: 'continuity',
    tickId: makeTickId('continuity', kernel.cursor()), revision: kernel.cursor(),
    participantId: 'one', submissionId, command,
  });
  return { kernel, delivered, host, prediction, submit, fail: (value: boolean) => { fail = value; } };
}

describe('SessionKernelHost to PredictionSession continuity', () => {
  it('requires a snapshot to adopt a numbered chain and never silently downgrades it', async () => {
    const { kernel, host, delivered } = setup();
    const initial = kernel.snapshot('one');
    if (initial.body.kind !== 'snapshot') throw new Error('snapshot expected');
    const prediction = new PredictionSession<JsonValue, View>({
      initial: { view: initial.body.view, transitionRevision: 0, viewRevision: 0 },
      applyPending: (view) => view,
    });
    await host.advance(0);
    expect(prediction.reconcile(delivered[0]!)).toMatchObject({ status: 'resync_required', reason: 'missing_base' });
    expect(prediction.reconcile(initial).status).toBe('applied');
    expect(prediction.reconcile(delivered[0]!).status).toBe('applied');
    await host.advance(1);
    const legacy = structuredClone(delivered[1]!);
    delete legacy.observationRevision;
    expect(prediction.reconcile(legacy)).toMatchObject({ status: 'resync_required', reason: 'observation_gap' });
    const regression = { ...delivered[1]!, observationRevision: 0 };
    expect(prediction.reconcile(regression)).toMatchObject({ status: 'resync_required', reason: 'observation_gap' });
    expect(prediction.reconcile(delivered[1]!).status).toBe('applied');
  });

  it('accepts sparse durable transitions after real ingest without snapshot repair', async () => {
    const { host, delivered, prediction, submit } = setup();
    await submit('one', { id: 'move' });
    await host.extension('note', { value: 1 });
    await host.advance(0);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatchObject({ transitionRevision: 3, observationRevision: 1 });
    expect(prediction.reconcile(delivered[0]!)).toMatchObject({ status: 'applied', view: { ticks: 1 } });
  });

  it('applies every catch-up envelope in one durable transition and ignores redelivery', async () => {
    const { host, delivered, prediction } = setup();
    await host.advance(2);
    expect(delivered).toHaveLength(3);
    expect(delivered.map(({ transitionRevision }) => transitionRevision)).toEqual([1, 1, 1]);
    expect(delivered.map(({ observationRevision }) => observationRevision)).toEqual([1, 2, 3]);
    for (const delta of delivered) expect(prediction.reconcile(delta).status).toBe('applied');
    expect(prediction.view()).toMatchObject({ ticks: 3 });
    for (const delta of delivered) expect(prediction.reconcile(delta).status).toBe('ignored');
  });

  it('detects a dropped rejection-only envelope and repairs pending identities from a snapshot', async () => {
    const { kernel, host, delivered, prediction, submit } = setup();
    const salt = '00112233445566778899aabbccddeeff';
    const hash = createCommitmentHash({ sessionId: 'continuity', seat: 'one', commitmentId: 0, windowRef: 0 }, salt, { move: 1 });
    await submit('commit', { id: 'move', commit: { scheme: COMMITMENT_SCHEME, commitmentId: 0, hash } });
    await host.advance(0);
    expect(prediction.reconcile(delivered[0]!).status).toBe('applied');
    const rejected = { id: 'move', reveal: { commitmentId: 0, salt, payload: { move: 2 } } };
    prediction.track({ participantId: 'one', submissionId: 'wrong', command: rejected });
    await submit('wrong', rejected);
    await host.advance(1);
    expect(delivered[1]).toMatchObject({ body: { kind: 'unchanged' }, rejections: [{ submissionId: 'wrong' }], observationRevision: 2 });
    await host.advance(1);
    expect(prediction.reconcile(delivered[2]!)).toMatchObject({ status: 'resync_required', reason: 'observation_gap' });
    expect(prediction.pending()).toHaveLength(1);
    const repair = kernel.snapshot('one', prediction.transitionWatermark);
    if ('status' in repair) throw new Error('unexpected compacted snapshot');
    expect(prediction.reconcile(repair)).toMatchObject({ status: 'applied', settled: ['wrong'] });
    expect(prediction.pending()).toEqual([]);
  });

  it('resets pending predictions when catch-up loses an acknowledgement envelope', async () => {
    const { kernel, host, delivered, submit } = setup();
    const prediction = new PredictionSession<JsonValue, View>({
      applyPending: (view) => ({ ...view, ticks: view.ticks + 1 }),
    });
    prediction.reconcile(kernel.snapshot('one'));
    prediction.predict({ participantId: 'one', submissionId: 'move', command: { id: 'move' } });
    await submit('move', { id: 'move' });
    await host.advance(2);
    expect(delivered[0]!.acknowledgements).toEqual([{ participantId: 'one', submissionId: 'move' }]);
    expect(prediction.reconcile(delivered[1]!)).toMatchObject({ status: 'resync_required', reason: 'observation_gap' });
    const repair = kernel.snapshot('one', prediction.transitionWatermark);
    if ('status' in repair) throw new Error('unexpected compacted snapshot');
    expect(repair.acknowledgements).toEqual([]);
    expect(prediction.reset(repair)).toMatchObject({ status: 'applied', view: { ticks: 3 }, reapplied: [] });
    expect(prediction.pending()).toEqual([]);
    await host.advance(3);
    expect(prediction.reconcile(delivered[3]!)).toMatchObject({ status: 'applied', view: { ticks: 4 }, reapplied: [] });
  });

  it('does not advance delivery counters on snapshot reads or failed persistence', async () => {
    const { kernel, host, delivered, fail } = setup();
    expect(kernel.snapshot('one')).toMatchObject({ observationRevision: 0 });
    expect(kernel.snapshot('one')).toMatchObject({ observationRevision: 0 });
    fail(true);
    await expect(host.advance(0)).rejects.toThrow('persist failed');
    expect(kernel.snapshot('one')).toMatchObject({ observationRevision: 0 });
    fail(false);
    await host.advance(0);
    expect(delivered[0]).toMatchObject({ observationRevision: 1 });
  });

  it('reconstructs the exact stream counter from full history and checkpoint plus tail', async () => {
    const { kernel, host, submit } = setup();
    await submit('first', { id: 'move' });
    await host.advance(1);
    const checkpoint = kernel.checkpoint();
    await host.extension('note', { value: 1 });
    await host.advance(3);
    const events = kernel.liveTranscript().events;
    const tail = events.filter(({ transitionRevision }) => transitionRevision > checkpoint.watermark.transitionRevision);
    const restored = rehydrateKernelFromCheckpoint(options, checkpoint, tail);
    const replayed = rehydrateKernel(options, kernel.liveTranscript());
    expect(restored.snapshot('one')).toEqual(kernel.snapshot('one'));
    expect(replayed.snapshot('one')).toEqual(kernel.snapshot('one'));
    expect(restored.snapshot('one')).toMatchObject({ observationRevision: 4 });
  });

  it('keeps legacy checkpoints unnumbered instead of guessing compacted rejection history', async () => {
    const { kernel, host, prediction, delivered } = setup();
    await host.advance(0);
    prediction.reconcile(delivered[0]!);
    const { integrityDigest: _digest, ...legacyContent } = structuredClone(kernel.checkpoint());
    delete legacyContent.protocol.observationRevisions;
    const legacy = {
      ...legacyContent,
      integrityDigest: bytesToHex(sha256(new TextEncoder().encode(canonicalJson(legacyContent as unknown as JsonValue)))),
    };
    const restored = rehydrateKernelFromCheckpoint(options, legacy, []);
    expect(restored.snapshot('one')).not.toHaveProperty('observationRevision');
    const prepared = restored.prepareAdvance(1);
    restored.commit(prepared);
    expect(prepared.deltas[0]).not.toHaveProperty('observationRevision');
    expect(prediction.reconcile(prepared.deltas[0]!)).toMatchObject({ status: 'resync_required', reason: 'observation_gap' });
    expect(prediction.reset(restored.snapshot('one')).status).toBe('applied');
    expect(restored.checkpoint().protocol).not.toHaveProperty('observationRevisions');
  });
});
