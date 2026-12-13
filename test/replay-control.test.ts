import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PROTOCOL_ID, PROTOCOL_VERSION, canonicalJson, makeTickId, type JsonValue } from '../src/protocol.js';
import { createReplayArtifact, createReplayLevelCursor, createTickRate, parseReplayJsonl, recheckReplayArtifact, recheckReplaySignatures,
  serializeReplayJsonl, validateReplayArtifact, runLevelSeed, SUBMISSION_SIGNATURE_ALGORITHM, exportSubmissionPublicKey,
  generateSubmissionKeyPair, signSubmissionV1, submissionGenesisHashV1, submissionRosterHashV1,
  type ReplayArtifact, type ReplayControlTransition, type ReplaySemanticAdapter, type SessionView, type TickReducer } from '../src/engine/index.js';
import { createMutableStateIsolation, createSessionKernel, finalizeReplay, finalizeRunReplay, rehydrateKernel, type CommandContext, type ControlTransitionContext } from '../src/session.js';
import { InMemorySessionEventStore, SessionKernelHost } from '../src/session-host.js';

type State = { value: number; ended: boolean; actions: number; trace: string[] };
interface View extends SessionView { value: number }
const initial = (): State => ({ value: 0, ended: false, actions: 0, trace: [] });
const reducer: TickReducer<null, State, View> = {
  init: initial,
  advance: (state, actions) => {
    for (const action of actions) {
      const command = action.payload as { kind: string; value?: number };
      state.value += command.value ?? 0;
      if (command.kind === 'finish') state.ended = true;
    }
    state.actions++;
    state.trace.push('tick');
    return state;
  },
  view: (state) => ({ status: state.ended ? 'ended' : 'playing', value: state.value,
    participation: { mode: 'simultaneous', seats: ['one'] } }),
  replayMetrics: (state) => ({ actionsUsed: state.actions }),
};
const commandToAction = (command: JsonValue, context: { participantId: string }) => ({ id: 'Action 1', seat: context.participantId, payload: command });
function classifyCommand(state: State, command: JsonValue, context: CommandContext) {
  if ((command as { kind: string }).kind !== 'interact') return { kind: 'intent' as const, action: commandToAction(command, context) };
  state.value += (command as { value: number }).value;
  state.trace.push('interaction');
  return { kind: 'interaction' as const, state };
}
function applyControlTransition(state: State, control: JsonValue, context: ControlTransitionContext) {
  const value = control as { kind?: string; value?: number };
  if (value.kind === 'end') state.ended = true;
  else state.value = value.value ?? state.value;
  state.trace.push(`control:${context.controlId}`);
  return state;
}
const adapter: ReplaySemanticAdapter<null, State> = { commandToAction, classifyCommand, applyControlTransition };
const options = {
  sessionId: 'control-test', game: { id: 'tests/control', version: '1', adapter: { id: 'tests/control', version: '1' } },
  levelId: 'one', level: null, seed: 1, seedPolicy: 'explicit' as const, seats: ['one'],
  cadence: { mode: 'ticks' as const, rate: createTickRate(20) }, hostTime: 'none' as const,
  reducer, classifyCommand, applyControlTransition,
  stateIsolation: createMutableStateIsolation({ capture: (state: State) => structuredClone(state),
    restore: (state: State, saved: State) => { Object.assign(state, structuredClone(saved)); } }),
};
function setup() {
  const kernel = createSessionKernel(options);
  const store = new InMemorySessionEventStore();
  const host = new SessionKernelHost(kernel, store, async () => undefined);
  const control = (controlId: string, control: JsonValue) => host.control({ participantId: 'one', controlId, control });
  const command = (submissionId: string, command: JsonValue) => host.command({
    protocol: PROTOCOL_ID, protocolVersion: PROTOCOL_VERSION, sessionId: options.sessionId,
    tickId: makeTickId(options.sessionId, kernel.cursor()), revision: kernel.cursor(), participantId: 'one', submissionId, command,
  });
  return { kernel, host, store, control, command };
}
const check = (artifact: ReplayArtifact<null>, historical = adapter) => recheckReplayArtifact(artifact,
  ({ game }) => game.adapter.id === options.game.adapter.id && game.adapter.version === '1' ? reducer : undefined,
  { semanticAdapterForLevel: () => historical });
function drain(artifact: ReplayArtifact<null>, state?: State) {
  const cursor = createReplayLevelCursor(artifact, 0, reducer, { semanticAdapter: adapter, initialState: state });
  const steps: { kind: string; cursor: number; tick: number; state: State }[] = [];
  let next = cursor.next();
  while (!next.done) {
    steps.push({ kind: next.value.record.kind, cursor: next.value.cursor, tick: next.value.tick, state: structuredClone(next.value.state) });
    next = cursor.next();
  }
  return { steps, ...next.value };
}

describe('portable ordered controls', () => {
  it('retains payloads in legacy action-only playback and copies its input artifact', () => {
    const artifact = createReplayArtifact({ sessionId: options.sessionId, game: options.game, seed: 1,
      seedPolicy: 'explicit', perm: [0], levels: [{ id: 'one', level: null, seed: 1,
        result: { status: 'ended', stars: null, actionsUsed: 1 } }],
      actions: [{ n: 0, levelIndex: 0, wireId: 'Action 1', canonicalId: 'Action 1', seat: 'one',
        payload: { kind: 'finish', value: 7 } }],
    });
    const cursor = createReplayLevelCursor(artifact, 0, reducer);
    (artifact.actions[0]!.payload as { value: number }).value = 999;
    const first = cursor.next();
    expect(first.done).toBe(false);
    expect(first.value.state.value).toBe(7);
    const done = cursor.next();
    expect(done.done).toBe(true);
    if (!done.done) throw new Error('completion expected');
    expect(done.value.check.ok).toBe(true);
  });
  it('finalizes a control-only terminal host with zero resolutions and canonical cross-language bytes', async () => {
    const { kernel, control } = setup();
    await control('end', { kind: 'end' });
    const artifact = finalizeReplay(kernel.liveTranscript(), { perm: [0] });
    expect(artifact.actions).toEqual([]);
    expect(artifact.header.formatVersion).toBe('1.6');
    expect(artifact.header.levels[0]!.result).toEqual({ status: 'ended', stars: null, actionsUsed: 0 });
    const jsonl = readFileSync(new URL('../fixtures/replay/gaos-replay-v1.6-control.golden.jsonl', import.meta.url), 'utf8');
    expect(serializeReplayJsonl(artifact)).toBe(jsonl);
    expect(parseReplayJsonl(jsonl)).toEqual(artifact);
    expect(check(artifact)).toMatchObject({ ok: true, verdict: 'unverifiable' });
    expect(drain(artifact).check.ok).toBe(true);
  });

  it('uses one fold for same-tick controls, interactions, resolutions, seek/reset, and historical rules', async () => {
    const { kernel, host, control, command } = setup();
    await control('first', { value: 2 });
    await control('second', { value: 3 });
    await command('inspect', { kind: 'interact', value: 5 });
    await command('move', { kind: 'move', value: 7 });
    await host.advance(0);
    await control('end', { kind: 'end' });
    const artifact = finalizeReplay(kernel.liveTranscript(), { perm: [0] });
    expect(check(artifact)).toMatchObject({ ok: true, verdict: 'unverifiable' });
    const played = drain(artifact);
    expect(played.check.ok).toBe(true);
    expect(played.state).toEqual({ value: 15, ended: true, actions: 1,
      trace: ['control:first', 'control:second', 'interaction', 'tick', 'control:end'] });
    expect(played.steps.slice(0, 3).map(({ cursor, tick }) => [cursor, tick])).toEqual([[0, 0], [0, 0], [0, 0]]);
    const stable = initial();
    const seek = createReplayLevelCursor(artifact, 0, reducer, { semanticAdapter: adapter, initialState: stable });
    seek.next(); seek.next();
    expect(stable.value).toBe(3);
    Object.assign(stable, initial()); // discard old cursor before restoring its caller-owned initial state
    const reset = drain(artifact, stable);
    expect(reset.state).toBe(stable);
    expect(reset.state).toEqual(played.state);
    const wrongRules = { ...adapter, applyControlTransition: (state: State) => ({ ...state, value: 999 }) };
    expect(check(artifact, wrongRules)).toMatchObject({ ok: false, verdict: 'rejected' });
    expect(rehydrateKernel(options, kernel.liveTranscript()).observe('one')).toEqual(kernel.observe('one'));
  });

  it('rejects control tampering, wrong cursor/tick, unknown adapter, and version downgrades', async () => {
    const { kernel, control } = setup(); await control('end', { kind: 'end' });
    const original = finalizeReplay(kernel.liveTranscript(), { perm: [0] });
    for (const mutate of [
      (record: ReplayControlTransition) => { record.control = { kind: 'keep-playing' }; },
      (record: ReplayControlTransition) => { record.cursor = 1; },
      (record: ReplayControlTransition) => { record.tick = 1; },
      (record: ReplayControlTransition) => { record.result!.actionsUsed = 100; },
    ]) {
      const artifact = structuredClone(original); mutate(artifact.records![0] as ReplayControlTransition);
      expect(check(artifact).verdict).toBe('rejected');
    }
    const older = structuredClone(original); older.header.formatVersion = '1.5';
    expect(validateReplayArtifact(older).join(' ')).toContain('requires formatVersion 1.6');
    const unknown = structuredClone(original); unknown.header.game.adapter.version = 'unknown';
    expect(check(unknown).verdict).toBe('rejected');
    expect(check(original, { commandToAction }).verdict).toBe('rejected');
  });

  it('rejects contradictory control result during kernel recovery', async () => {
    const { kernel, control } = setup(); await control('end', { kind: 'end' });
    const transcript = structuredClone(kernel.liveTranscript());
    const event = transcript.events.find((entry) => entry.kind === 'control-transition')!;
    if (event.kind !== 'control-transition') throw new Error('control expected');
    event.result!.status = 'playing';
    expect(() => rehydrateKernel(options, transcript)).toThrow('result does not match');
    delete event.result;
    expect(rehydrateKernel(options, transcript).observe('one').status).toBe('ended');
    expect(() => finalizeReplay(transcript, { perm: [0] })).toThrow('lacks result metadata');
  });

  it('keeps old controls without result when a later terminal resolution establishes the final result', async () => {
    const { kernel, host, control, command } = setup();
    await control('first', { value: 2 });
    await command('finish', { kind: 'finish' }); await host.advance(0);
    const transcript = structuredClone(kernel.liveTranscript());
    for (const event of transcript.events) if (event.kind === 'control-transition') delete event.result;
    expect(check(finalizeReplay(transcript, { perm: [0] }))).toMatchObject({ ok: true, verdict: 'unverifiable' });
  });

  it('rejects duplicate control identities and controls appended after terminal state', async () => {
    const { kernel, control } = setup(); await control('end', { kind: 'end' });
    await expect(control('extra', { value: 5 })).rejects.toThrow('already terminal');
    const artifact = finalizeReplay(kernel.liveTranscript(), { perm: [0] });
    const record = artifact.records![0] as ReplayControlTransition;
    artifact.records!.push({ ...record, n: 1 });
    expect(validateReplayArtifact(artifact).length).toBeGreaterThan(0);
    artifact.records![1] = { ...record, n: 1, controlId: 'extra' };
    expect(check(artifact).problems.join(' ')).toContain('after terminal state');
    const transcript = structuredClone(kernel.liveTranscript());
    const event = transcript.events.find((entry) => entry.kind === 'control-transition')!;
    if (event.kind !== 'control-transition') throw new Error('control expected');
    const forged = { ...transcript, events: [...transcript.events,
      { ...event, eventId: 'extra', transitionRevision: event.transitionRevision + 1, controlId: 'extra' }] };
    expect(() => rehydrateKernel(options, forged)).toThrow('after terminal state');
  });

  it('preserves control order and independent cursors in a multi-level finalized run', () => {
    const seed = 42;
    const transcripts = [0, 1].map((levelIndex) => {
      const kernel = createSessionKernel({ ...options, levelId: `level-${levelIndex}`, seed: runLevelSeed(seed, levelIndex) });
      kernel.commit(kernel.prepareControlTransition({ participantId: 'one', controlId: 'setup', control: { value: levelIndex + 1 } }));
      kernel.commit(kernel.prepareControlTransition({ participantId: 'one', controlId: 'end', control: { kind: 'end' } }));
      return kernel.liveTranscript();
    });
    const artifact = finalizeRunReplay(transcripts, { seed, perm: [0], advancePolicy: 'play-all-levels' });
    expect(artifact.records!.map(({ n, levelIndex }) => [n, levelIndex])).toEqual([[0, 0], [1, 0], [2, 1], [3, 1]]);
    expect(check(artifact)).toMatchObject({ ok: true, verdict: 'unverifiable' });
    const cursor = createReplayLevelCursor(artifact, 1, reducer, { semanticAdapter: adapter });
    expect(cursor.next().value.state.value).toBe(2);
    expect(cursor.next().value.state.ended).toBe(true);
    expect(cursor.next().done).toBe(true);
  });

  it.each(['seat', 'host'] as const)('does not promote unsigned %s control provenance when every gameplay submission is signed', async (kind) => {
    const pair = await generateSubmissionKeyPair();
    const seatKeys = [{ id: 'one', publicKey: await exportSubmissionPublicKey(pair.publicKey), alg: SUBMISSION_SIGNATURE_ALGORITHM, signingTier: { N: 10 } }];
    const hostControl: NonNullable<ReplaySemanticAdapter<null, State>['applyHostControlTransition']> = (state, control, context) =>
      applyControlTransition(state, control, { ...context, participantId: context.actorId });
    const kernel = createSessionKernel({ ...options, seatKeys, signaturePolicy: { scheme: 'gaos.submission.ed25519.v1' },
      ...(kind === 'host' ? { applyHostControlTransition: hostControl } : {}) });
    const host = new SessionKernelHost(kernel, new InMemorySessionEventStore(), async () => undefined);
    const envelope = { sessionId: options.sessionId, seat: 'one', submissionId: 'signed', cursor: 0, tick: 0,
      command: { kind: 'move', value: 1 }, clientTime: 1,
      prevChainHash: submissionGenesisHashV1(options.sessionId, 'one', submissionRosterHashV1(seatKeys)) };
    await host.command({ protocol: PROTOCOL_ID, protocolVersion: PROTOCOL_VERSION,
      sessionId: options.sessionId, tickId: makeTickId(options.sessionId, 0), revision: 0,
      participantId: 'one', submissionId: 'signed', command: envelope.command,
      clientTime: envelope.clientTime, prevChainHash: envelope.prevChainHash, sig: await signSubmissionV1(pair.privateKey, envelope) });
    await host.advance(0);
    if (kind === 'host') await host.hostControl({ actorId: 'actual-admin', controlId: 'end', control: { kind: 'end' } });
    else await host.control({ participantId: 'one', controlId: 'end', control: { kind: 'end' } });
    const artifact = finalizeReplay(kernel.liveTranscript(), { perm: [0] });
    expect(recheckReplaySignatures(artifact).state).toBe('signed');
    const checked = check(artifact, { ...adapter, applyHostControlTransition: hostControl });
    expect(checked).toMatchObject({ ok: true, verdict: 'unverifiable' });
    expect(checked.diagnostics.join(' ')).toContain('control provenance is unverifiable');
  });
});
