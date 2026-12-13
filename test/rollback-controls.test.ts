import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { canonicalJson, type JsonValue } from '../src/protocol.js';
import {
  RollbackTimeline, createReplayArtifact, createReplayLevelCursor, parseReplayJsonl,
  recheckReplayArtifact, serializeReplayJsonl, validateReplayArtifact,
  type RollbackControl, type RollbackInput, type ReplayRecord, type ReplaySemanticAdapter,
  type SessionView, type TickReducer,
} from '../src/engine/index.js';

type State = { tick: number; value: number; actions: number; trace: string[]; ended: boolean };
type Level = { initial: State; initialCursor: number };
const initial = (tick = 0): State => ({ tick, value: 1, actions: 0, trace: [], ended: false });
const reducer: TickReducer<Level, State, SessionView> = {
  init: (level) => structuredClone(level.initial),
  advance: (state, actions) => {
    for (const action of actions) {
      state.value += (action.payload as { add: number }).add;
      state.trace.push(`input:${action.seat}`);
      if (action.seat === 'fail') throw new Error('input failed');
    }
    state.actions += actions.length;
    state.tick++;
    return state;
  },
  view: (state) => ({ status: state.ended ? 'ended' : 'playing', stars: state.value }),
  replayMetrics: (state) => ({ actionsUsed: state.actions }),
};
const applyHostControlTransition = (state: State, command: JsonValue, context: { controlId: string }) => {
  const control = command as { multiply?: number; add?: number; fail?: boolean; end?: boolean };
  state.value = state.value * (control.multiply ?? 1) + (control.add ?? 0);
  state.trace.push(`control:${context.controlId}`);
  if (control.fail) throw new Error('control failed');
  if (control.end) state.ended = true;
  return state;
};
const control = (controlId: string, tick = 0, actorId = 'host', sequence = 0, value: JsonValue = { multiply: 2 }): RollbackControl =>
  ({ controlId, actorId, tick, sequence, control: value });
const input = (id = 'one', tick = 0, seat = 'a'): RollbackInput =>
  ({ id, tick, seat, sequence: 0, actions: [{ id: 'Action 1', payload: { add: 3 } }] });
function setup(state = initial(), initialCursor = 0, retention = 4) {
  return new RollbackTimeline({ state, reducer, initialTick: state.tick, initialCursor, sessionId: 'room',
    applyHostControlTransition, maxRollbackTicks: retention, maxFutureTicks: 4,
    capture: (state) => structuredClone(state), restore: (_state, snapshot) => structuredClone(snapshot) });
}
const adapter: ReplaySemanticAdapter<Level, State> = {
  applyHostControlTransition,
  initialPosition: (state, level) => ({ tick: state.tick, cursor: level.initialCursor }),
};
function artifactFor(timeline: ReturnType<typeof setup>, level: Level) {
  const records = timeline.records().map((row, n): ReplayRecord => row.kind === 'host-control-transition'
    ? { kind: row.kind, n, levelIndex: 0, actorId: row.control.actorId, controlId: row.control.controlId,
      control: row.control.control, tick: row.control.tick, cursor: row.context.cursor,
      canonicalControl: canonicalJson(row.control.control), result: row.result }
    : { kind: row.kind, n, levelIndex: 0, tick: row.tick, cause: 'tick',
      inputs: row.actions.map((action) => ({ wireId: action.id, canonicalId: action.id, seat: action.seat, payload: action.payload })) });
  const actions = records.flatMap((row) => row.kind === 'resolution'
    ? row.inputs.map((action) => ({ ...action, levelIndex: 0, tick: row.tick })) : []).map((action, n) => ({ ...action, n }));
  return createReplayArtifact({ sessionId: 'room', game: { id: 'test', version: '1', adapter: { id: 'test', version: '1' } },
    seed: 1, seedPolicy: 'explicit', perm: [0], actions, levels: [{ id: 'segment', seed: 1, level,
      result: { status: 'playing', stars: timeline.state.value, actionsUsed: timeline.state.actions },
      completion: { kind: 'prefix', tick: timeline.nextTick, cursor: timeline.cursor } }], records });
}

describe('rollback host controls', () => {
  it('applies open controls immediately, before inputs, in canonical actor/sequence/id order', () => {
    const timeline = setup();
    timeline.submitControl(control('z', 0, 'z'));
    timeline.submitControl(control('b', 0, 'a', 1, { add: 2 }));
    timeline.submitControl(control('a', 0, 'a', 1, { multiply: 3 }));
    timeline.submitControl(control('z-early', 0, 'a', 0, { add: 4 }));
    expect(timeline.state.value).toBe(34);
    expect(timeline.state.tick).toBe(0);
    expect(timeline.cursor).toBe(0);
    expect(timeline.records().map((row) => row.kind)).toEqual(Array(4).fill('host-control-transition'));
    timeline.submit(input());
    timeline.advanceThrough(0);
    expect(timeline.state.value).toBe(37);
    expect(timeline.state.trace).toEqual(['control:z-early', 'control:a', 'control:b', 'control:z', 'input:a']);
    expect(timeline.records().at(-1)).toMatchObject({ kind: 'resolution', tick: 0, cursor: 0, result: { stars: 37, actionsUsed: 1 } });
  });

  it('converges after late controls or late inputs, refolding current-open controls and results', () => {
    const onTime = setup(); const lateControl = setup(); const lateInput = setup();
    onTime.submitControl(control('old')); onTime.submit(input());
    lateControl.submit(input()); lateInput.submitControl(control('old'));
    for (const timeline of [onTime, lateControl, lateInput]) {
      timeline.advanceThrough(1);
      timeline.submitControl(control('head', 2));
    }
    expect(lateControl.submitControl(control('old')).status).toBe('resimulated');
    expect(lateInput.submit(input()).status).toBe('resimulated');
    expect(lateControl.state).toEqual(onTime.state);
    expect(lateInput.state).toEqual(onTime.state);
    expect(lateControl.records()).toEqual(onTime.records());
    expect(lateInput.records()).toEqual(onTime.records());
    expect(onTime.state.value).toBe(10);
    expect(onTime.records().at(-1)).toMatchObject({ context: { tick: 2, cursor: 2 }, result: { stars: 10 } });
  });

  it('deduplicates tuple identities, rejects conflicts, and detaches retained/exported payloads', () => {
    const timeline = setup();
    const command = control('a:b', 0, 'c');
    timeline.submitControl(command);
    expect(timeline.submitControl(structuredClone(command)).status).toBe('duplicate');
    expect(() => timeline.submitControl({ ...command, sequence: 1 })).toThrow(/reused/);
    timeline.submitControl(control('b', 0, 'c:a'));
    (command.control as { multiply: number }).multiply = 99;
    (timeline.controls()[0]!.control as { multiply: number }).multiply = 99;
    const row = timeline.records()[0]!;
    if (row.kind === 'host-control-transition') { row.result.stars = -1; (row.context as { tick: number }).tick = 99; }
    expect(timeline.controls()).toHaveLength(2);
    expect(timeline.records()[0]).toMatchObject({ result: { stars: 2 }, context: { tick: 0 } });
    expect(timeline.state.value).toBe(4);
  });

  it('atomically restores state, cursor, records and accepted identities on failed folds', () => {
    const timeline = setup();
    timeline.submitControl(control('old'));
    timeline.advanceThrough(1);
    timeline.submitControl(control('head', 2));
    const before = structuredClone(timeline.state); const records = timeline.records(); const controls = timeline.controls();
    for (const tick of [0, 2]) expect(() => timeline.submitControl(control('failure', tick, 'a', 0, { add: 8, fail: true }))).toThrow('control failed');
    expect(() => timeline.submit(input('failure', 0, 'fail'))).toThrow('input failed');
    expect(timeline.state).toEqual(before);
    expect(timeline.records()).toEqual(records);
    expect(timeline.controls()).toEqual(controls);
    expect(timeline.inputs()).toEqual([]);
    expect([timeline.nextTick, timeline.cursor]).toEqual([2, 2]);
    expect(timeline.submitControl(control('failure', 0, 'a', 0, { add: 8 })).status).toBe('resimulated');
  });

  it('transfers a detached pre-open checkpoint with current/future history without double application', () => {
    const timeline = setup(initial(7), 40);
    timeline.submitControl(control('head', 7));
    timeline.submitControl(control('future', 8));
    timeline.submit(input('pending', 7));
    const checkpoint = timeline.checkpoint((state) => state);
    expect(checkpoint).toMatchObject({ nextTick: 7, cursor: 40, sessionId: 'room', state: { value: 1, trace: [] } });
    expect(timeline.state.value).toBe(2);
    const replica = setup(checkpoint.state, checkpoint.cursor);
    for (const command of checkpoint.controls) replica.submitControl(command);
    for (const command of checkpoint.inputs) replica.submit(command);
    expect(replica.state).toEqual(timeline.state);
    const again = replica.checkpoint((state) => state);
    expect(again).toEqual(checkpoint);
    checkpoint.state.value = 99;
    for (const peer of [timeline, replica]) peer.advanceThrough(7);
    expect(replica.state).toEqual(timeline.state);
    expect(replica.state.value).toBe(10);
    expect(replica.cursor).toBe(41);
    expect(() => replica.checkpoint((state) => { state.value = 99; throw Error('serializer'); })).toThrow('serializer');
    expect(replica.state.value).toBe(10);
  });

  it('bounds controls and records, supports the floor, and resets/disposes all history', () => {
    const timeline = setup(initial(), 0, 1);
    timeline.submitControl(control('old'));
    expect(() => timeline.submitControl(control('far', 5))).toThrow(/maxFutureTicks/);
    timeline.submitControl(control('future', 3));
    timeline.advanceThrough(2);
    expect(timeline.retentionFloor).toBe(2);
    expect(timeline.controls().map((row) => row.controlId)).toEqual(['future']);
    expect(timeline.submitControl(control('old')).status).toBe('resync_required');
    expect(timeline.records()).toHaveLength(2);
    expect(timeline.submitControl(control('expired', 1)).status).toBe('resync_required');
    expect(timeline.submitControl(control('boundary', 2)).status).toBe('resimulated');
    timeline.reset(8, initial(8), 12);
    expect([timeline.nextTick, timeline.cursor, timeline.retentionFloor]).toEqual([8, 12, 8]);
    expect(timeline.records()).toEqual([]); expect(timeline.controls()).toEqual([]);
    timeline.submitControl(control('new', 8)); timeline.dispose();
    expect(timeline.controls()).toEqual([]); expect(timeline.records()).toEqual([]);
  });

  it('rolls back a future failing control and preserves the previously applied open head', () => {
    const timeline = setup();
    timeline.submitControl(control('head'));
    timeline.submitControl(control('future', 2, 'host', 0, { fail: true }));
    const before = structuredClone(timeline.state); const records = timeline.records();
    expect(() => timeline.advanceThrough(2)).toThrow('control failed');
    expect(timeline.state).toEqual(before);
    expect(timeline.records()).toEqual(records);
    expect([timeline.nextTick, timeline.cursor]).toEqual([0, 0]);
    expect(timeline.controls()).toHaveLength(2);
  });

  it('counts cursors safely at large ticks and rejects overflow before mutation', () => {
    const tick = Number.MAX_SAFE_INTEGER - 1;
    const timeline = setup(initial(tick), 2);
    timeline.advanceThrough(tick);
    expect(timeline.cursor).toBe(3);
    const overflow = setup(initial(), Number.MAX_SAFE_INTEGER);
    expect(() => overflow.advanceThrough(0)).toThrow(/cursor/);
    expect(overflow.state).toEqual(initial());
  });

  it('releases pruned snapshots, backup snapshots and dispose handles without leaking', () => {
    const active = new Set<State>();
    const timeline = new RollbackTimeline({ state: initial(), reducer, sessionId: 'room', applyHostControlTransition,
      maxRollbackTicks: 2,
      capture: (state) => { const snapshot = structuredClone(state); active.add(snapshot); return snapshot; },
      restore: (_state, snapshot) => { expect(active.has(snapshot)).toBe(true); return structuredClone(snapshot); },
      release: (snapshot) => { expect(active.delete(snapshot)).toBe(true); } });
    timeline.submit(input('old'));
    for (let tick = 0; tick < 20; tick++) timeline.advanceThrough(tick);
    expect(active.size).toBe(3);
    expect(timeline.submit(input('old')).status).toBe('resync_required');
    expect(() => timeline.submitControl(control('fail', 18, 'host', 0, { fail: true }))).toThrow('control failed');
    expect(active.size).toBe(3);
    timeline.checkpoint((state) => state);
    expect(active.size).toBe(3);
    timeline.reset(30, initial(30));
    expect(active.size).toBe(1);
    timeline.dispose();
    expect(active.size).toBe(0);
  });

  it('requires a pinned session identity and does not fold beyond terminal controls', () => {
    expect(() => new RollbackTimeline({ state: initial(), reducer, applyHostControlTransition,
      capture: (state) => structuredClone(state), restore: (_state, snapshot) => snapshot })).toThrow(/sessionId/);
    const timeline = setup();
    timeline.submitControl(control('end', 0, 'host', 0, { end: true }));
    const before = structuredClone(timeline.state); const records = timeline.records();
    expect(() => timeline.submitControl(control('later', 0, 'z'))).toThrow(/terminal/);
    expect(() => timeline.advanceThrough(0)).toThrow(/terminal/);
    expect(timeline.state).toEqual(before); expect(timeline.records()).toEqual(records);
    expect(timeline.controls()).toHaveLength(1);
  });

  it('keeps input-only reducers free of new view/metric requirements', () => {
    const timeline = new RollbackTimeline({ state: initial(), reducer: { ...reducer, replayMetrics: undefined,
      view: () => { throw Error('view must not run'); } },
      capture: (state) => structuredClone(state), restore: (_state, snapshot) => structuredClone(snapshot) });
    timeline.submit(input()); timeline.advanceThrough(0);
    expect(timeline.state.value).toBe(4);
    expect(timeline.records()).toEqual([]);
    expect(() => timeline.submitControl(control('disabled'))).toThrow(/not enabled/);
  });
});

describe('native replay prefixes', () => {
  function recordedSegment() {
    const level = { initial: initial(7), initialCursor: 40 };
    const timeline = setup(structuredClone(level.initial), level.initialCursor);
    timeline.submitControl(control('seat', 7)); timeline.submit(input('one', 7)); timeline.advanceThrough(7);
    timeline.submitControl(control('start', 8));
    return { timeline, artifact: artifactFor(timeline, level) };
  }
  const recheck = (artifact: ReturnType<typeof artifactFor>) => recheckReplayArtifact(artifact, () => reducer, { semanticAdapterForLevel: () => adapter });

  it('replays a nonzero segment with genuine open-control results and playing closure', () => {
    const { timeline, artifact } = recordedSegment();
    expect(artifact.header.formatVersion).toBe('1.8');
    expect(serializeReplayJsonl(artifact)).toBe(readFileSync(new URL('../fixtures/replay/gaos-replay-v1.8-prefix.golden.jsonl', import.meta.url), 'utf8'));
    const parsed = parseReplayJsonl<Level>(serializeReplayJsonl(artifact));
    expect(recheck(parsed).ok).toBe(true);
    const cursor = createReplayLevelCursor(parsed, 0, reducer, { semanticAdapter: adapter });
    let step = cursor.next();
    while (!step.done) step = cursor.next();
    expect(step.value.check.ok).toBe(true);
    expect(step.value.state).toEqual(timeline.state);
    expect(timeline.state.ended).toBe(false);
  });

  it.each([[0, 0], [7, 40]])('roundtrips a prefix finalized immediately at checkpoint %i/%i', (tick, initialCursor) => {
    const timeline = setup(initial(tick), initialCursor);
    const checkpoint = timeline.checkpoint((state) => state);
    const level = { initial: checkpoint.state, initialCursor: checkpoint.cursor };
    const artifact = artifactFor(timeline, level);
    const jsonl = serializeReplayJsonl(artifact);
    expect(jsonl.trim().split('\n')).toHaveLength(1);
    const parsed = parseReplayJsonl<Level>(jsonl);
    expect(parsed.records).toEqual([]);
    expect(parsed).toEqual(artifact);
    expect(serializeReplayJsonl(parsed)).toBe(jsonl);
    expect(recheck(parsed).ok).toBe(true);
    const step = createReplayLevelCursor(parsed, 0, reducer, { semanticAdapter: adapter }).next();
    expect(step.done).toBe(true);
    if (!step.done) throw Error('empty prefix yielded a record');
    expect(step.value.check.ok).toBe(true);
    expect(step.value.state).toEqual(timeline.state);
    parsed.header.levels[0]!.completion!.cursor++;
    expect(recheck(parsed).ok).toBe(false);
  });

  it.each(['1.0', '1.3', '1.7', '1.8'] as const)('preserves historical header-only action streams at version %s', formatVersion => {
    const timeline = setup();
    const artifact = artifactFor(timeline, { initial: initial(), initialCursor: 0 });
    delete artifact.records;
    delete artifact.header.levels[0]!.completion;
    artifact.header.levels[0]!.result = { status: 'won', stars: 1, actionsUsed: 0 };
    artifact.header.formatVersion = formatVersion;
    const parsed = parseReplayJsonl(serializeReplayJsonl(artifact));
    expect(parsed).toEqual(artifact);
    expect(parsed).not.toHaveProperty('records');
  });

  it('supports an empty prefix and controls-only prefix at the initial open position', () => {
    const level = { initial: initial(7), initialCursor: 40 }; const timeline = setup(initial(7), 40);
    expect(recheck(artifactFor(timeline, level)).ok).toBe(true);
    timeline.submitControl(control('seat', 7));
    expect(recheck(artifactFor(timeline, level)).ok).toBe(true);
  });

  it('rejects wrong end/start boundaries, altered control results and missing historical position', () => {
    for (const field of ['tick', 'cursor'] as const) {
      const { artifact } = recordedSegment(); artifact.header.levels[0]!.completion![field]++;
      expect(recheck(artifact).problems.join(';')).toMatch(/prefix completion/);
    }
    const { artifact: pastEnd } = recordedSegment();
    pastEnd.records!.push({ kind: 'checkpoint', n: pastEnd.records!.length, levelIndex: 0, tick: 9, digest: 0 });
    expect(validateReplayArtifact(pastEnd).join(';')).toMatch(/exceeds prefix completion/);
    const { artifact } = recordedSegment();
    const row = artifact.records![0]!;
    if (row.kind === 'host-control-transition') row.result.stars = 99;
    expect(recheck(artifact).problems.join(';')).toMatch(/result does not match/);
    const { artifact: unpinned } = recordedSegment();
    const missing = recheckReplayArtifact(unpinned, () => reducer, { semanticAdapterForLevel: () => ({ applyHostControlTransition }) });
    expect(missing.problems.join(';')).toMatch(/open cursor 0 and tick 0/);
    const { artifact: wrongStart } = recordedSegment(); wrongStart.header.levels[0]!.level.initialCursor++;
    expect(recheck(wrongStart).ok).toBe(false);
  });

  it('requires version1.8, explicit playing closure, grouped records and final-level placement', () => {
    const { artifact } = recordedSegment(); artifact.header.formatVersion = '1.7';
    expect(validateReplayArtifact(artifact).join(';')).toMatch(/requires formatVersion 1.8/);
    artifact.header.formatVersion = '1.8'; delete artifact.header.levels[0]!.completion;
    expect(validateReplayArtifact(artifact).join(';')).toMatch(/result.status/);
    const { artifact: terminal } = recordedSegment(); terminal.header.levels[0]!.result.status = 'ended';
    expect(validateReplayArtifact(terminal).join(';')).toMatch(/prefix result must be playing/);
    const { artifact: ungrouped } = recordedSegment(); delete ungrouped.records;
    expect(validateReplayArtifact(ungrouped).join(';')).toMatch(/prefix requires records/);
    const { artifact: multiple } = recordedSegment();
    multiple.header.levels.push({ ...structuredClone(multiple.header.levels[0]!), index: 1, id: 'second' });
    expect(validateReplayArtifact(multiple).join(';')).toMatch(/prefix must be the final level/);
  });
});
