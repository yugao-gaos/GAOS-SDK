import { canonicalJson, type JsonValue } from '../protocol.js';
import type { HostControlTransitionInput, HostControlTransitionContext, HostControlTransitionReducer } from '../session.js';
import { replayMetricsFor, type Reducer, type SessionView, type SubmittedAction } from './contracts.js';
import type { ReplayHostControlTransition } from './replay-format.js';
import { canonicalizeLockstepInputs, resimulate, type LockstepInput } from './lockstep.js';

export interface RollbackInput extends LockstepInput {
  /** Stable identity within the seat; retries must contain identical content. */
  id: string;
  /** Authored order within this seat and tick, independent of network arrival. */
  sequence: number;
}

export interface RollbackControl extends HostControlTransitionInput {
  tick: number;
  /** Authored order within this actor and tick, independent of arrival. */
  sequence: number;
}

/** Derived fold output, retained over the same horizon as rollback snapshots. */
export type RollbackRecord =
  | { kind: 'host-control-transition'; control: RollbackControl; context: HostControlTransitionContext; result: ReplayHostControlTransition['result'] }
  | { kind: 'resolution'; tick: number; cursor: number; inputs: RollbackInput[]; actions: SubmittedAction[]; result: ReplayHostControlTransition['result'] };

export interface RollbackCheckpoint<T> {
  /** Detached state BEFORE controls at nextTick; restore before pending history. */
  state: T;
  nextTick: number;
  cursor: number;
  sessionId?: string;
  inputs: RollbackInput[];
  controls: RollbackControl[];
}

export interface RollbackTimelineOptions<TLevel, TState, TView extends SessionView, TSnapshot> {
  state: TState;
  reducer: Reducer<TLevel, TState, TView>;
  /** Return an independent snapshot or a persistent snapshot handle. */
  capture(state: TState): TSnapshot;
  /** Restore all reducer state, scheduled work, and random state. */
  restore(state: TState, snapshot: TSnapshot): TState;
  /** Snapshot cleanup must not throw. */
  release?(snapshot: TSnapshot): void;
  initialTick?: number;
  initialCursor?: number;
  /** Required when host controls are enabled. */
  sessionId?: string;
  /** Enables zero-tick controls and derived records; requires replay metrics. */
  applyHostControlTransition?: HostControlTransitionReducer<TState>;
  maxRollbackTicks?: number;
  maxFutureTicks?: number;
  applyEmptyTick?(state: TState, tick: number): TState;
}

export interface RollbackSubmissionResult {
  status: 'recorded' | 'duplicate' | 'resimulated' | 'resync_required';
  nextTick: number;
  retentionFloor: number;
  fromTick?: number;
}

function assertTick(tick: number, label: string): void {
  if (!Number.isSafeInteger(tick) || tick < 0) {
    throw new RangeError(`${label} must be a non-negative safe integer`);
  }
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Bounded lockstep history and late-input correction using the same canonical
 * action fold as replay. The timeline owns every live tick; products must not
 * advance its reducer state independently. A failed fold restores both runtime
 * and history, including mutations made before the reducer throws.
 */
export class RollbackTimeline<TLevel, TState, TView extends SessionView, TSnapshot> {
  private currentState: TState;
  private currentTick: number;
  private currentCursor: number;
  private floor: number;
  private readonly history = new Map<string, { input: RollbackInput; canonical: string }>();
  private readonly controlHistory = new Map<string, { control: RollbackControl; canonical: string }>();
  private readonly foldedRecords = new Map<number, RollbackRecord[]>();
  private snapshots = new Map<number, TSnapshot>();
  readonly maxRollbackTicks: number;
  readonly maxFutureTicks: number;

  constructor(private readonly options: RollbackTimelineOptions<TLevel, TState, TView, TSnapshot>) {
    this.currentState = options.state;
    this.currentTick = options.initialTick ?? 0;
    this.currentCursor = options.initialCursor ?? 0;
    this.floor = this.currentTick;
    this.maxRollbackTicks = options.maxRollbackTicks ?? 60;
    this.maxFutureTicks = options.maxFutureTicks ?? 60;
    assertTick(this.currentTick, 'initialTick');
    assertTick(this.currentCursor, 'initialCursor');
    if (options.applyHostControlTransition && (typeof options.sessionId !== 'string' || !options.sessionId.trim())) {
      throw new TypeError('host controls require a non-empty sessionId');
    }
    assertTick(this.maxRollbackTicks, 'maxRollbackTicks');
    assertTick(this.maxFutureTicks, 'maxFutureTicks');
    this.snapshots.set(this.currentTick, options.capture(this.currentState));
  }

  get cursor(): number { return this.currentCursor; }
  get nextTick(): number { return this.currentTick; }
  get retentionFloor(): number { return this.floor; }
  /** The reducer-owned state. Use capture when a detached copy is needed. */
  get state(): TState { return this.currentState; }

  submit(input: RollbackInput): RollbackSubmissionResult {
    if (typeof input.id !== 'string' || !input.id) throw new TypeError('rollback input id must be non-empty');
    assertTick(input.sequence, 'sequence');
    const normalized = canonicalizeLockstepInputs([input])[0]!;
    for (const action of normalized.actions) {
      if (action.seat !== undefined && action.seat !== normalized.seat) {
        throw new TypeError(`action seat ${action.seat} contradicts lockstep envelope seat ${normalized.seat}`);
      }
    }
    const detached: RollbackInput = structuredClone({ ...normalized, id: input.id, sequence: input.sequence });
    const canonical = canonicalJson(detached as unknown as JsonValue);
    const key = JSON.stringify([input.seat, input.id]);
    const previous = this.history.get(key);
    if (previous) {
      if (previous.canonical !== canonical) throw new TypeError('rollback input id was reused with different content');
      return this.result('duplicate');
    }
    if (input.tick < this.floor) return this.result('resync_required');
    if (input.tick > this.currentTick + this.maxFutureTicks) {
      throw new RangeError('rollback input exceeds maxFutureTicks');
    }
    this.history.set(key, { input: detached, canonical });
    if (input.tick >= this.currentTick) return this.result('recorded');
    try {
      this.fold(input.tick, this.currentTick - 1);
    } catch (error) {
      this.history.delete(key);
      throw error;
    }
    return { ...this.result('resimulated'), fromTick: input.tick };
  }

  submitControl(control: RollbackControl): RollbackSubmissionResult {
    if (!this.options.applyHostControlTransition) throw new TypeError('host controls are not enabled');
    for (const key of ['actorId', 'controlId'] as const) {
      if (typeof control[key] !== 'string' || !control[key].trim()) throw new TypeError(`rollback control ${key} must be non-empty`);
    }
    assertTick(control.tick, 'tick');
    assertTick(control.sequence, 'sequence');
    const detached = structuredClone(control);
    const canonical = canonicalJson(detached as unknown as JsonValue);
    const key = JSON.stringify([control.actorId, control.controlId]);
    const previous = this.controlHistory.get(key);
    if (previous) {
      if (previous.canonical !== canonical) throw new TypeError('rollback control id was reused with different content');
      return this.result('duplicate');
    }
    if (control.tick < this.floor) return this.result('resync_required');
    if (control.tick > this.currentTick + this.maxFutureTicks) throw new RangeError('rollback control exceeds maxFutureTicks');
    this.controlHistory.set(key, { control: detached, canonical });
    if (control.tick > this.currentTick) return this.result('recorded');
    try {
      // Include the open head even when no gameplay tick is resolved.
      this.fold(control.tick, this.currentTick - 1);
    } catch (error) {
      this.controlHistory.delete(key);
      throw error;
    }
    return control.tick === this.currentTick ? this.result('recorded')
      : { ...this.result('resimulated'), fromTick: control.tick };
  }

  /** Resolve all ticks through the supplied inclusive boundary. */
  advanceThrough(throughTick: number): TState {
    assertTick(throughTick, 'throughTick');
    if (throughTick >= Number.MAX_SAFE_INTEGER) throw new RangeError('throughTick must leave room for nextTick');
    if (throughTick < this.currentTick) return this.currentState;
    this.fold(this.currentTick, throughTick);
    return this.currentState;
  }

  private result(status: RollbackSubmissionResult['status']): RollbackSubmissionResult {
    return { status, nextTick: this.currentTick, retentionFloor: this.floor };
  }

  private ordered(fromTick: number, throughTick: number): RollbackInput[] {
    return [...this.history.values()].map(({ input }) => input)
      .filter(({ tick }) => tick >= fromTick && tick <= throughTick)
      .sort((a, b) => a.tick - b.tick || compareText(a.seat, b.seat)
        || a.sequence - b.sequence || compareText(a.id, b.id));
  }

  private orderedControls(fromTick: number, throughTick: number): RollbackControl[] {
    return [...this.controlHistory.values()].map(({ control }) => control)
      .filter(({ tick }) => tick >= fromTick && tick <= throughTick)
      .sort((a, b) => a.tick - b.tick || compareText(a.actorId, b.actorId)
        || a.sequence - b.sequence || compareText(a.controlId, b.controlId));
  }

  private foldResult(): ReplayHostControlTransition['result'] {
    const { reducer } = this.options;
    const view = reducer.replayMetrics === undefined ? reducer.view(this.currentState)
      : (reducer.sessionView?.(this.currentState) ?? reducer.view(this.currentState));
    return { status: view.status, stars: view.stars ?? null, actionsUsed: replayMetricsFor(reducer, this.currentState, view).actionsUsed };
  }

  private fold(fromTick: number, throughTick: number): void {
    if (!this.snapshots.has(fromTick)) throw new RangeError('rollback snapshot is no longer retained');
    const nextTick = throughTick + 1;
    const nextCursor = this.currentCursor + (nextTick - this.currentTick);
    assertTick(nextCursor, 'cursor');
    const previous = this.options.capture(this.currentState);
    const nextSnapshots = new Map<number, TSnapshot>();
    const nextRecords = new Map<number, RollbackRecord[]>();
    const inputs = this.ordered(fromTick, throughTick);
    const controls = this.orderedControls(fromTick, nextTick);
    let inputIndex = 0;
    let controlIndex = 0;
    const controlReducer = this.options.applyHostControlTransition;
    try {
      this.currentState = this.options.restore(this.currentState, this.snapshots.get(fromTick)!);
      for (let tick = fromTick; tick <= nextTick; tick++) {
        const cursor = nextCursor - (nextTick - tick);
        const records: RollbackRecord[] = [];
        while (controlIndex < controls.length && controls[controlIndex]!.tick === tick) {
          const control = controls[controlIndex++]!;
          const context: HostControlTransitionContext = { sessionId: this.options.sessionId!, actorId: control.actorId, controlId: control.controlId, tick, cursor };
          this.assertPlaying();
          this.currentState = controlReducer!(this.currentState, structuredClone(control.control), { ...context });
          records.push({ kind: 'host-control-transition', control, context, result: this.foldResult() });
        }
        if (tick < nextTick) {
          const start = inputIndex;
          while (inputIndex < inputs.length && inputs[inputIndex]!.tick === tick) inputIndex++;
          const tickInputs = inputs.slice(start, inputIndex);
          if (controlReducer) this.assertPlaying();
          this.currentState = resimulate(this.options.reducer, this.currentState, structuredClone(tickInputs), {
            fromTick: tick, throughTick: tick, applyEmptyTick: this.options.applyEmptyTick,
          });
          if (controlReducer) records.push({ kind: 'resolution', tick, cursor, inputs: tickInputs,
            actions: tickInputs.flatMap((input) => input.actions.map((action) => ({ ...action, seat: action.seat ?? input.seat }))),
            result: this.foldResult() });
          // Restore points always precede controls at this next tick.
          nextSnapshots.set(tick + 1, this.options.capture(this.currentState));
        }
        if (controlReducer) nextRecords.set(tick, records);
      }
    } catch (error) {
      this.currentState = this.options.restore(this.currentState, previous);
      for (const snapshot of nextSnapshots.values()) this.options.release?.(snapshot);
      throw error;
    } finally {
      this.options.release?.(previous);
    }
    for (const [tick, snapshot] of nextSnapshots) {
      if (this.snapshots.has(tick)) this.options.release?.(this.snapshots.get(tick)!);
      this.snapshots.set(tick, snapshot);
    }
    for (const [tick, records] of nextRecords) this.foldedRecords.set(tick, records);
    this.currentTick = nextTick;
    this.currentCursor = nextCursor;
    this.trimBefore(Math.max(this.floor, this.currentTick - this.maxRollbackTicks));
  }

  private assertPlaying(): void {
    const { reducer } = this.options;
    if ((reducer.sessionView?.(this.currentState) ?? reducer.view(this.currentState)).status !== 'playing') {
      throw new TypeError('cannot fold after terminal state');
    }
  }

  controls(): readonly RollbackControl[] {
    return structuredClone(this.orderedControls(this.floor, Number.MAX_SAFE_INTEGER));
  }

  /** Available for control-enabled timelines; includes controls at the open head. */
  records(): readonly RollbackRecord[] {
    return structuredClone([...this.foldedRecords].sort(([a], [b]) => a - b).flatMap(([, records]) => records));
  }

  /** Serialize a pre-control restore point and its pending history for transfer. */
  checkpoint<T>(serialize: (state: TState) => T): RollbackCheckpoint<T> {
    const previous = this.options.capture(this.currentState);
    try {
      this.currentState = this.options.restore(this.currentState, this.snapshots.get(this.currentTick)!);
      return structuredClone({ state: serialize(this.currentState), nextTick: this.currentTick, cursor: this.currentCursor,
        ...(this.options.sessionId === undefined ? {} : { sessionId: this.options.sessionId }),
        inputs: this.ordered(this.currentTick, Number.MAX_SAFE_INTEGER),
        controls: this.orderedControls(this.currentTick, Number.MAX_SAFE_INTEGER) });
    } finally {
      this.currentState = this.options.restore(this.currentState, previous);
      this.options.release?.(previous);
    }
  }

  inputs(): readonly RollbackInput[] {
    return structuredClone(this.ordered(this.floor, Number.MAX_SAFE_INTEGER));
  }

  /** Advance the retention floor without discarding the current restore point. */
  trimBefore(tick: number): void {
    assertTick(tick, 'retention floor');
    if (tick > this.currentTick) throw new RangeError('retention floor cannot exceed nextTick');
    this.floor = Math.max(this.floor, tick);
    for (const [key, { input }] of this.history) {
      if (input.tick < this.floor) this.history.delete(key);
    }
    for (const [key, { control }] of this.controlHistory) {
      if (control.tick < this.floor) this.controlHistory.delete(key);
    }
    for (const recordTick of this.foldedRecords.keys()) {
      if (recordTick < this.floor) this.foldedRecords.delete(recordTick);
    }
    for (const [snapshotTick, snapshot] of this.snapshots) {
      if (snapshotTick < this.floor) {
        this.options.release?.(snapshot);
        this.snapshots.delete(snapshotTick);
      }
    }
  }

  /** Call after replacing product state with an authoritative full snapshot. */
  reset(nextTick = 0, state: TState = this.currentState, cursor = 0): void {
    assertTick(nextTick, 'nextTick');
    assertTick(cursor, 'cursor');
    const snapshot = this.options.capture(state);
    for (const previous of this.snapshots.values()) this.options.release?.(previous);
    this.snapshots = new Map([[nextTick, snapshot]]);
    this.history.clear();
    this.controlHistory.clear();
    this.foldedRecords.clear();
    this.currentState = state;
    this.currentTick = nextTick;
    this.currentCursor = cursor;
    this.floor = nextTick;
  }

  dispose(): void {
    for (const snapshot of this.snapshots.values()) this.options.release?.(snapshot);
    this.snapshots.clear();
    this.history.clear();
    this.controlHistory.clear();
    this.foldedRecords.clear();
  }
}
