import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { canonicalJson, type JsonValue } from '../src/protocol.js';
import { createReplayLevelCursor, createTickRate, recheckReplayArtifact, serializeReplayJsonl,
  validateReplayArtifact, type ReplayHostControlTransition, type ReplaySemanticAdapter, type TickReducer, type TickView } from '../src/engine/index.js';
import { createMutableStateIsolation, createSessionKernel, finalizeReplay, rehydrateKernel, rehydrateKernelFromCheckpoint,
  type HostControlTransitionContext, type SessionHistoryLookup } from '../src/session.js';
import { InMemorySessionEventStore, SessionKernelHost } from '../src/session-host.js';

type State = { count: number; ended: boolean; trace: string[] };
const init = (): State => ({ count: 0, ended: false, trace: [] });
const reducer: TickReducer<null, State, TickView> = {
  init,
  advance: (state) => { state.count++; state.trace.push('tick'); return state; },
  view: (state) => ({ status: state.ended ? 'ended' : 'playing', actions: [], hud: { actionsUsed: state.count },
    participation: { mode: 'simultaneous', seats: ['one'] } }),
};
function hostReducer(state: State, control: JsonValue, context: HostControlTransitionContext) {
  state.count += (control as { amount?: number }).amount ?? 0;
  state.trace.push(`host:${context.actorId}:${context.controlId}`);
  if ((control as { end?: boolean }).end) state.ended = true;
  if ((control as { fail?: boolean }).fail) throw new Error('host reducer failed');
  return state;
}
const options = { sessionId: 'host-actor', game: { id: 'host-test', version: '1', adapter: { id: 'host-test', version: '1' } },
  levelId: 'one', level: null, seed: 1, seedPolicy: 'explicit' as const, seats: ['one'],
  cadence: { mode: 'ticks' as const, rate: createTickRate(20) }, hostTime: 'none' as const, reducer,
  commandToAction: (command: JsonValue) => ({ id: 'Action 1', payload: command }),
  applyControlTransition: (state: State) => { state.trace.push('seat'); return state; },
  applyHostControlTransition: hostReducer,
  stateIsolation: createMutableStateIsolation({ capture: (state: State) => structuredClone(state),
    restore: (state: State, saved: State) => Object.assign(state, structuredClone(saved)) }),
};
const adapter: ReplaySemanticAdapter<null, State> = { commandToAction: options.commandToAction,
  applyControlTransition: options.applyControlTransition, applyHostControlTransition: hostReducer };
const hostInput = (controlId: string, control: JsonValue = {}, actorId = 'admin-user') => ({ actorId, controlId, control });
const check = (artifact: ReturnType<typeof finalizeReplay<null>>) => recheckReplayArtifact(artifact, () => reducer, { semanticAdapterForLevel: () => adapter });

describe('explicit non-player host controls', () => {
  it('keeps real actor identity outside gameplay seats and retains independent idempotency', async () => {
    const kernel = createSessionKernel(options); const host = new SessionKernelHost(kernel, new InMemorySessionEventStore(), async () => {});
    const before = kernel.awaitingSeats();
    const input = hostInput('start', { amount: 2 });
    expect(await host.hostControl(input)).toMatchObject({ status: 'accepted', actorId: 'admin-user' });
    expect(kernel.sessionHeader().seats).toEqual(['one']); expect(kernel.awaitingSeats()).toEqual(before);
    expect(() => kernel.observe('admin-user')).toThrow();
    expect(() => kernel.prepareControlTransition({ participantId: 'admin-user', controlId: 'x', control: {} })).toThrow('unknown participant');
    expect(await host.hostControl(input)).toMatchObject({ status: 'duplicate' });
    await expect(host.hostControl({ ...input, control: { amount: 3 } })).rejects.toThrow('different canonical');
    await host.control({ participantId: 'one', controlId: 'same', control: {} });
    await host.hostControl(hostInput('same', {}, 'one'));
    expect(kernel.liveTranscript().events.filter((event) => event.kind === 'host-control-transition')).toHaveLength(2);
  });

  it('keeps arbitrary actor/id pairs distinct through durable recovery', () => {
    const kernel = createSessionKernel(options);
    const inputs = [hostInput('x\u0000y', { amount: 1 }, 'one'), hostInput('y', { amount: 2 }, 'one\u0000x')];
    for (const input of inputs) kernel.commit(kernel.prepareHostControlTransition(input));
    expect(kernel.observe('one').hud.actionsUsed).toBe(3);
    for (const recovered of [rehydrateKernel(options, kernel.liveTranscript()), rehydrateKernelFromCheckpoint(options, kernel.checkpoint(), [])]) {
      for (const input of inputs) {
        const duplicate = recovered.prepareHostControlTransition(input);
        expect(duplicate.result.status).toBe('duplicate'); recovered.abort(duplicate);
      }
    }
    kernel.commit(kernel.prepareHostControlTransition(hostInput('end', { end: true })));
    expect(check(finalizeReplay(kernel.liveTranscript(), { perm: [0] })).ok).toBe(true);
  });

  it('runs authorization inside the existing lane and recovers after a rejected actor', async () => {
    const kernel = createSessionKernel(options); const store = new InMemorySessionEventStore();
    const host = new SessionKernelHost(kernel, store, async () => {});
    let authorize = true;
    const revoke = host.maintenance(() => { authorize = false; });
    const denied = host.hostControl(hostInput('denied', { amount: 999 }), { beforePrepare: async () => {
      await Promise.resolve(); if (!authorize) throw new Error('not an administrator');
    } });
    await revoke; await expect(denied).rejects.toThrow('not an administrator');
    expect(await store.load()).toEqual([]); expect(kernel.observe('one').hud.actionsUsed).toBe(0);
    await host.hostControl(hostInput('valid', { amount: 1 }), { beforePrepare: () => { authorize = true; } });
    expect(kernel.observe('one').hud.actionsUsed).toBe(1);
  });

  it('restores mutable state on throw, abort and failed persistence, and fences repair reads', async () => {
    const kernel = createSessionKernel(options);
    expect(() => kernel.prepareHostControlTransition(hostInput('throw', { amount: 9, fail: true }))).toThrow('host reducer failed');
    const aborted = kernel.prepareHostControlTransition(hostInput('abort', { amount: 9 })); kernel.abort(aborted);
    expect(kernel.observe('one').hud.actionsUsed).toBe(0);
    let reject!: (error: Error) => void;
    const persisted = new Promise<void>((_, fail) => { reject = fail; });
    const host = new SessionKernelHost(kernel, { persist: () => persisted, load: async () => [] }, async () => {});
    const write = host.hostControl(hostInput('persist', { amount: 9 }));
    let readFinished = false;
    const read = host.inspect((context) => { readFinished = true; return context.observe('one'); });
    await Promise.resolve(); expect(readFinished).toBe(false);
    reject(new Error('store unavailable')); await expect(write).rejects.toThrow('store unavailable');
    expect((await read).hud.actionsUsed).toBe(0);
  });

  it('restores host receipts across checkpoint, compaction and a contiguous event tail', async () => {
    const store = new InMemorySessionEventStore(); const history = new Map<string, string>();
    const lookup: SessionHistoryLookup = { gameplaySubmission: () => false, interestCommand: () => undefined, saltIdentity: () => undefined,
      hostControlTransition: (actor, id) => history.get(canonicalJson([actor, id])) };
    const configured = { ...options, historyLookup: lookup };
    const kernel = createSessionKernel(configured); const host = new SessionKernelHost(kernel, store, async () => {});
    const input = hostInput('first', { amount: 2 }); await host.hostControl(input);
    history.set(canonicalJson([input.actorId, input.controlId]), canonicalJson(input.control));
    const checkpoint = kernel.checkpoint();
    const restoredCheckpoint = rehydrateKernelFromCheckpoint(configured, checkpoint, []);
    const checkpointDuplicate = restoredCheckpoint.prepareHostControlTransition(input);
    expect(checkpointDuplicate.result).toMatchObject({ status: 'duplicate' }); restoredCheckpoint.abort(checkpointDuplicate);
    kernel.compact(checkpoint, { checkpointDurablyCommitted: true, historyDurablyCommitted: true, checkpointDigest: checkpoint.integrityDigest });
    const compacted = kernel.checkpoint(); expect(compacted.protocol.hostControls).toEqual([]);
    await host.hostControl(hostInput('second', { amount: 3 }));
    const tail = (await store.load()).filter((event) => event.transitionRevision > compacted.watermark.transitionRevision);
    const restored = rehydrateKernelFromCheckpoint(configured, compacted, tail);
    expect(restored.observe('one')).toEqual(kernel.observe('one'));
    const duplicate = restored.prepareHostControlTransition(input); expect(duplicate.result.status).toBe('duplicate'); restored.abort(duplicate);
    expect(() => restored.prepareHostControlTransition({ ...input, control: { amount: 99 } })).toThrow('different canonical');
  });

  it('retains legacy headers without silently enabling host controls and rejects missing capability/result', async () => {
    const { applyHostControlTransition: _host, ...legacy } = options;
    const old = createSessionKernel(legacy); old.commit(old.prepareControlTransition({ participantId: 'one', controlId: 'old', control: {} }));
    const restored = rehydrateKernel(options, old.liveTranscript());
    expect(restored.sessionHeader().hostControl).toBeUndefined();
    expect(restored.observe('one')).toEqual(old.observe('one'));
    const bareLegacy = rehydrateKernel(options, old.liveTranscript().events);
    expect(bareLegacy.sessionHeader().hostControl).toBeUndefined();
    expect(() => bareLegacy.prepareHostControlTransition(hostInput('no-bare-upgrade'))).toThrow('no host-control capability');
    expect(() => restored.prepareHostControlTransition(hostInput('no-upgrade'))).toThrow('no host-control capability');
    expect(rehydrateKernelFromCheckpoint(options, old.checkpoint(), []).sessionHeader().hostControl).toBeUndefined();
    const current = createSessionKernel(options); current.commit(current.prepareHostControlTransition(hostInput('end', { end: true })));
    expect(serializeReplayJsonl(finalizeReplay(current.liveTranscript(), { perm: [0] }))).toBe(
      readFileSync(new URL('../fixtures/replay/gaos-replay-v1.7-host-control.golden.jsonl', import.meta.url), 'utf8'));
    const transcript = structuredClone(current.liveTranscript());
    expect(() => rehydrateKernel(legacy, transcript)).toThrow('header does not match');
    expect(() => rehydrateKernel(options, transcript.events)).toThrow('complete transcript');
    delete transcript.header.hostControl;
    expect(() => rehydrateKernel(options, transcript)).toThrow('no control reducer');
    const missingResult = structuredClone(current.liveTranscript());
    delete (missingResult.events[0] as { result?: unknown }).result;
    expect(() => rehydrateKernel(options, missingResult)).toThrow('result does not match');
  });

  it('folds mixed controls in order, supports seek and finalizes a terminal host result', async () => {
    const kernel = createSessionKernel(options); const host = new SessionKernelHost(kernel, new InMemorySessionEventStore(), async () => {});
    await host.hostControl(hostInput('start', { amount: 2 })); await host.control({ participantId: 'one', controlId: 'seat', control: {} });
    await host.advance(0); await host.hostControl(hostInput('end', { end: true }));
    const artifact = finalizeReplay(kernel.liveTranscript(), { perm: [0] });
    expect(artifact.header.formatVersion).toBe('1.7'); expect(check(artifact)).toMatchObject({ ok: true, verdict: 'unverifiable' });
    expect(serializeReplayJsonl(artifact)).toContain('"actorId":"admin-user"');
    const state = init(); const cursor = createReplayLevelCursor(artifact, 0, reducer, { semanticAdapter: adapter, initialState: state });
    cursor.next(); Object.assign(state, init());
    const reset = createReplayLevelCursor(artifact, 0, reducer, { semanticAdapter: adapter, initialState: state });
    let next = reset.next(); while (!next.done) next = reset.next();
    expect(next.value.check.ok).toBe(true); expect(state.trace).toEqual(['host:admin-user:start', 'seat', 'tick', 'host:admin-user:end']);
    expect(rehydrateKernel(options, kernel.liveTranscript()).observe('one')).toEqual(kernel.observe('one'));
    for (const mutate of [
      (record: ReplayHostControlTransition) => { record.control = { amount: 999 }; },
      (record: ReplayHostControlTransition) => { record.cursor = 9; },
      (record: ReplayHostControlTransition) => { record.actorId = ''; },
      (record: ReplayHostControlTransition) => { record.result.actionsUsed = 999; },
    ]) { const bad = structuredClone(artifact); mutate(bad.records![0] as ReplayHostControlTransition); expect(check(bad).verdict).toBe('rejected'); }
    const downgraded = structuredClone(artifact); downgraded.header.formatVersion = '1.6';
    expect(validateReplayArtifact(downgraded).join(' ')).toContain('requires formatVersion 1.7');
    expect(recheckReplayArtifact(artifact, () => reducer).verdict).toBe('rejected');
  });
});
