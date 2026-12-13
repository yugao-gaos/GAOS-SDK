import { describe, expect, it } from 'vitest';
import { canonicalJson } from '../src/protocol.js';
import { fnv1a } from '../src/engine/index.js';
import { PredictionSession, type ObservationDelta } from '../src/session.js';

type View = { value: number };
type Command = { add: number };
type Runtime = { value: number; queue: number[]; rules: { executions: number } };

function snapshot(transitionRevision: number, value: number, viewRevision = transitionRevision): ObservationDelta<View> {
  return {
    seat: 'one', transitionRevision, viewRevision, tick: transitionRevision,
    codec: 'v2', origin: 'snapshot', acknowledgements: [], rejections: [],
    body: { kind: 'snapshot', view: { value } },
    viewDigest: fnv1a(canonicalJson({ value })),
  };
}

function setup() {
  const runtime: Runtime = { value: 0, queue: [], rules: { executions: 0 } };
  let fail = false;
  const session = new PredictionSession<Command, View, Runtime>({
    initial: { view: { value: 0 }, transitionRevision: 0, viewRevision: 0 },
    mutable: {
      capture: () => structuredClone(runtime),
      restore: (state) => Object.assign(runtime, structuredClone(state)),
      // Intentionally only replaces visible data; SDK must restore queued work.
      applyAuthoritative: (view) => { runtime.value = view.value; },
      applyPending: ({ command }) => {
        runtime.queue.push(command.add);
        if (fail) {
          runtime.rules.executions++;
          throw new Error('rule failure');
        }
      },
      view: () => ({ value: runtime.value }),
    },
  });
  return { session, runtime, fail: (value: boolean) => { fail = value; } };
}

const command = { participantId: 'one', submissionId: 'p1', command: { add: 4 } };

describe('mutable prediction conformance', () => {
  it('replaces queued predictions for consecutive updates before a local tick', () => {
    const { session, runtime } = setup();
    session.predict(command);
    session.reconcile(snapshot(1, 10));
    session.reconcile(snapshot(2, 20));
    expect(runtime.queue).toEqual([4]);
    runtime.value += runtime.queue.splice(0).reduce((a, b) => a + b, 0);
    expect(runtime.value).toBe(24);
    expect(session.pending()).toHaveLength(1);
  });

  it('deduplicates local identities and preserves participant scoping', () => {
    const { session, runtime } = setup();
    session.predict(command);
    session.predict(command);
    session.track(command);
    expect(runtime.queue).toEqual([4]);
    expect(session.pending()).toHaveLength(1);
    expect(() => session.predict({ ...command, command: { add: 9 } })).toThrow(/reused/);
    session.predict({ ...command, participantId: 'two' });
    const delta = snapshot(1, 4);
    delta.acknowledgements = [{ participantId: 'one', submissionId: 'p1' }];
    session.reconcile(delta);
    expect(session.pending()).toEqual([{ ...command, participantId: 'two' }]);
    expect(runtime.queue).toEqual([4]);
  });

  it('drops rejected work even with an unchanged observation', () => {
    const { session, runtime } = setup();
    session.predict(command);
    const delta = snapshot(1, 0, 0);
    delta.origin = 'resolution';
    delta.body = { kind: 'unchanged' };
    delta.rejections = [{ seat: 'one', transitionRevision: 1, tick: 0, participantId: 'one', submissionId: 'p1', code: 'commit_mismatch' }];
    expect(session.reconcile(delta)).toMatchObject({ status: 'applied', settled: ['p1'] });
    expect(runtime.queue).toEqual([]);
    expect(session.pending()).toEqual([]);
  });

  it('rolls back failed prediction and correction without settling or advancing watermarks', () => {
    const { session, runtime, fail } = setup();
    fail(true);
    expect(() => session.predict(command)).toThrow('rule failure');
    expect(runtime).toEqual({ value: 0, queue: [], rules: { executions: 0 } });
    expect(session.pending()).toEqual([]);
    fail(false);
    session.predict(command);
    session.predict({ ...command, submissionId: 'p2' });
    fail(true);
    const delta = snapshot(1, 10);
    delta.acknowledgements = [{ participantId: 'one', submissionId: 'p1' }];
    expect(() => session.reconcile(delta)).toThrow('rule failure');
    expect(runtime).toEqual({ value: 0, queue: [4, 4], rules: { executions: 0 } });
    expect(session.pending()).toHaveLength(2);
    expect(session.transitionWatermark).toBe(0);
    fail(false);
    expect(session.reconcile(delta)).toMatchObject({ status: 'applied', settled: ['p1'], reapplied: ['p2'] });
    expect(runtime.queue).toEqual([4]);
  });

  it('does not mutate the runtime on gaps, stale updates, or invalid reset', () => {
    const { session, runtime } = setup();
    session.predict(command);
    const gap = snapshot(2, 99);
    gap.origin = 'resolution';
    expect(session.reconcile(gap)).toMatchObject({ status: 'resync_required', reason: 'transition_gap' });
    const viewGap = snapshot(1, 99, 3);
    viewGap.origin = 'resolution';
    expect(session.reconcile(viewGap)).toMatchObject({ status: 'resync_required', reason: 'view_gap' });
    expect(session.reconcile(snapshot(0, 99))).toMatchObject({ status: 'ignored' });
    const invalid = snapshot(10, 99);
    invalid.viewDigest = 0;
    expect(session.reset(invalid)).toMatchObject({ status: 'resync_required', reason: 'invalid_delta' });
    expect(runtime).toEqual({ value: 0, queue: [4], rules: { executions: 0 } });
    expect(session.pending()).toHaveLength(1);
  });

  it('reset and detach restore prediction-free runtime queues', () => {
    const { session, runtime } = setup();
    runtime.queue.push(4);
    session.track(command);
    expect(runtime.queue).toEqual([4]);
    expect(session.reset(snapshot(10, 50))).toMatchObject({ status: 'applied', settled: ['p1'], reapplied: [] });
    expect(runtime.queue).toEqual([]);
    expect(runtime.value).toBe(50);
    session.predict({ ...command, submissionId: 'p2' });
    session.dispose();
    expect(runtime.queue).toEqual([]);
    expect(session.pending()).toEqual([]);
    expect(session.view()).toBeUndefined();
  });

  it('leaves the default pure predictor atomic when applyPending throws', () => {
    const session = new PredictionSession<Command, View>({
      initial: { view: { value: 0 }, transitionRevision: 0, viewRevision: 0 },
      applyPending: (view, { command }) => {
        view.value += command.add;
        if (command.add < 0) throw new Error('bad input');
        return view;
      },
    });
    expect(() => session.predict({ ...command, command: { add: -1 } })).toThrow();
    expect(session.pending()).toEqual([]);
    expect(session.view()).toEqual({ value: 0 });
  });
});
