/**
 * Decision timing for playtests and evaluation.
 *
 * A {@link DecisionStopwatch} measures how long each seat takes to answer each
 * pending decision. It is a local observer: it keeps its records outside match
 * state, commands and replay, so timing never changes what a match does or how
 * it verifies. Products choose the seat ids and phase names, and decide which
 * seats to time (for example only seats a person plays).
 *
 * The clock is injectable so tests and offline tools can drive it by hand.
 */

/** A decision a seat is being asked to make. */
export interface PendingDecision<TSeat extends string = string, TPhase extends string = string> {
  seat: TSeat;
  phase: TPhase;
  /**
   * Identifies one decision within its phase, for example a prompt id. Two
   * decisions in the same phase with different ids are timed separately.
   */
  id?: string;
}

/** How a timed decision ended. */
export type DecisionTimingStatus = 'complete' | 'abandoned';

/** One timed decision. */
export interface DecisionTimingRecord<TSeat extends string = string, TPhase extends string = string>
  extends PendingDecision<TSeat, TPhase> {
  status: DecisionTimingStatus;
  /** Clock reading when the decision started. */
  startedAt: number;
  /** Clock reading when the decision ended. */
  endedAt: number;
  /** Time spent deciding, paused time excluded. */
  activeMs: number;
  /** Time the stopwatch was paused while the decision was open. */
  pausedMs: number;
}

/** A decision that is still open, with its time so far. */
export type OpenDecisionTiming<TSeat extends string = string, TPhase extends string = string> =
  Omit<DecisionTimingRecord<TSeat, TPhase>, 'status' | 'endedAt'>;

/** Count, total, mean, median and longest of a set of durations. */
export interface DecisionTimingStats {
  count: number;
  totalMs: number;
  meanMs: number;
  medianMs: number;
  maxMs: number;
}

/** Statistics of completed decisions, by seat, by phase and by both. */
export interface DecisionTimingSummary<TSeat extends string = string, TPhase extends string = string> {
  overall: DecisionTimingStats;
  bySeat: (DecisionTimingStats & { seat: TSeat })[];
  byPhase: (DecisionTimingStats & { phase: TPhase })[];
  bySeatAndPhase: (DecisionTimingStats & { seat: TSeat; phase: TPhase })[];
  /** Decisions that ended without an answer. They are left out of every statistic. */
  abandoned: number;
}

export interface DecisionStopwatchOptions {
  /**
   * Monotonic clock in milliseconds. Defaults to `performance.now()`, or
   * `Date.now()` where `performance` is missing.
   */
  now?: () => number;
}

interface OpenEntry<TSeat extends string, TPhase extends string> {
  decision: PendingDecision<TSeat, TPhase>;
  startedAt: number;
  activeMs: number;
  pausedMs: number;
  /** Clock reading up to which `activeMs` and `pausedMs` are counted. */
  countedTo: number;
}

const defaultNow = (): number => (globalThis.performance ?? Date).now();

function sameDecision(left: PendingDecision, right: PendingDecision): boolean {
  return left.phase === right.phase && left.id === right.id;
}

const byText = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

/**
 * Statistics for a list of durations in milliseconds. An empty list gives
 * zeros. The median of an even count is the mean of the two middle values.
 */
export function decisionTimingStats(durations: readonly number[]): DecisionTimingStats {
  const count = durations.length;
  if (count === 0) return { count: 0, totalMs: 0, meanMs: 0, medianMs: 0, maxMs: 0 };
  const sorted = [...durations].sort((left, right) => left - right);
  const totalMs = sorted.reduce((sum, value) => sum + value, 0);
  const middle = Math.floor(count / 2);
  const medianMs = count % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
  return { count, totalMs, meanMs: totalMs / count, medianMs, maxMs: sorted[count - 1]! };
}

/**
 * Summarise timed decisions by seat, by phase and by seat and phase. Only
 * completed decisions are measured. Groups are sorted by seat, then phase, in
 * code-unit order, so the same records always give the same summary.
 */
export function summarizeDecisionTimes<TSeat extends string, TPhase extends string>(
  records: readonly DecisionTimingRecord<TSeat, TPhase>[],
): DecisionTimingSummary<TSeat, TPhase> {
  const complete = records.filter((record) => record.status === 'complete');
  const group = <K extends string>(keyOf: (record: DecisionTimingRecord<TSeat, TPhase>) => K) => {
    const groups = new Map<K, { first: DecisionTimingRecord<TSeat, TPhase>; durations: number[] }>();
    for (const record of complete) {
      const key = keyOf(record);
      const entry = groups.get(key);
      if (entry) entry.durations.push(record.activeMs);
      else groups.set(key, { first: record, durations: [record.activeMs] });
    }
    return [...groups.values()];
  };
  const bySeat = group((record) => record.seat)
    .map(({ first, durations }) => ({ seat: first.seat, ...decisionTimingStats(durations) }))
    .sort((left, right) => byText(left.seat, right.seat));
  const byPhase = group((record) => record.phase)
    .map(({ first, durations }) => ({ phase: first.phase, ...decisionTimingStats(durations) }))
    .sort((left, right) => byText(left.phase, right.phase));
  const bySeatAndPhase = group((record) => JSON.stringify([record.seat, record.phase]))
    .map(({ first, durations }) => ({ seat: first.seat, phase: first.phase, ...decisionTimingStats(durations) }))
    .sort((left, right) => byText(left.seat, right.seat) || byText(left.phase, right.phase));
  return {
    overall: decisionTimingStats(complete.map((record) => record.activeMs)),
    bySeat,
    byPhase,
    bySeatAndPhase,
    abandoned: records.length - complete.length,
  };
}

/**
 * Measures how long each seat takes over each decision.
 *
 * Each seat has at most one open decision. Several seats can decide at the
 * same time. Pausing (for example while the table is hidden or the match is
 * paused) moves time from `activeMs` to `pausedMs` for every open decision.
 */
export class DecisionStopwatch<TSeat extends string = string, TPhase extends string = string> {
  private readonly now: () => number;
  private readonly open = new Map<TSeat, OpenEntry<TSeat, TPhase>>();
  private readonly done: DecisionTimingRecord<TSeat, TPhase>[] = [];
  private isPaused = false;
  private lastAt: number | undefined;

  constructor(options: DecisionStopwatchOptions = {}) {
    this.now = options.now ?? defaultNow;
  }

  /** Whether the stopwatch is paused. */
  get paused(): boolean {
    return this.isPaused;
  }

  /** Finished decisions, in the order they ended. */
  get records(): readonly DecisionTimingRecord<TSeat, TPhase>[] {
    return this.done.map((record) => ({ ...record }));
  }

  /**
   * Start timing a decision. If the seat already has the same decision open,
   * nothing changes. If it has a different one open, that one is abandoned.
   */
  start(decision: PendingDecision<TSeat, TPhase>): void {
    this.begin(decision, this.read());
  }

  private begin(decision: PendingDecision<TSeat, TPhase>, at: number): void {
    const current = this.open.get(decision.seat);
    if (current && sameDecision(current.decision, decision)) return;
    if (current) this.close(decision.seat, 'abandoned', at);
    this.open.set(decision.seat, {
      decision: { ...decision },
      startedAt: at,
      activeMs: 0,
      pausedMs: 0,
      countedTo: at,
    });
  }

  /** The seat answered: record its open decision as complete. */
  stop(seat: TSeat): DecisionTimingRecord<TSeat, TPhase> | undefined {
    return this.close(seat, 'complete', this.read());
  }

  /**
   * The seat's open decision ended without an answer, for example because the
   * match restarted or the seat was handed to another controller.
   */
  abandon(seat: TSeat): DecisionTimingRecord<TSeat, TPhase> | undefined {
    return this.close(seat, 'abandoned', this.read());
  }

  /**
   * Follow the decisions the game is waiting for. Seats no longer waiting
   * complete their decision; seats waiting on a different decision abandon the
   * old one and start the new one; new seats start. Seats that stopped waiting
   * are closed first, in the order they started, then the rest in the order
   * given. A seat may appear only once.
   */
  sync(pending: Iterable<PendingDecision<TSeat, TPhase>>): void {
    const at = this.read();
    const waiting = new Map<TSeat, PendingDecision<TSeat, TPhase>>();
    for (const decision of pending) {
      if (waiting.has(decision.seat)) throw new RangeError(`Seat ${decision.seat} has two pending decisions.`);
      waiting.set(decision.seat, decision);
    }
    for (const seat of [...this.open.keys()]) {
      if (!waiting.has(seat)) this.close(seat, 'complete', at);
    }
    for (const decision of waiting.values()) this.begin(decision, at);
  }

  /** Stop counting time as active until {@link resume}. */
  pause(): void {
    this.read();
    this.isPaused = true;
  }

  /** Count time as active again. */
  resume(): void {
    this.read();
    this.isPaused = false;
  }

  /** The seat's open decision and its time so far. */
  current(seat: TSeat): OpenDecisionTiming<TSeat, TPhase> | undefined {
    this.read();
    const entry = this.open.get(seat);
    return entry && this.openView(entry);
  }

  /** Every open decision and its time so far, in the order they started. */
  pending(): OpenDecisionTiming<TSeat, TPhase>[] {
    this.read();
    return [...this.open.values()].map((entry) => this.openView(entry));
  }

  /** Statistics of the completed decisions so far. */
  summary(): DecisionTimingSummary<TSeat, TPhase> {
    return summarizeDecisionTimes(this.done);
  }

  /**
   * Abandon every open decision, clear the records and return them. The
   * paused state is kept. The next clock reading starts a new baseline, so a
   * new run may use a clock that starts again from zero.
   */
  reset(): DecisionTimingRecord<TSeat, TPhase>[] {
    const at = this.read();
    for (const seat of [...this.open.keys()]) this.close(seat, 'abandoned', at);
    const previous = this.done.splice(0);
    this.lastAt = undefined;
    return previous;
  }

  private openView(entry: OpenEntry<TSeat, TPhase>): OpenDecisionTiming<TSeat, TPhase> {
    return { ...entry.decision, startedAt: entry.startedAt, activeMs: entry.activeMs, pausedMs: entry.pausedMs };
  }

  /** Read the clock and count elapsed time into every open decision. */
  private read(): number {
    const value = this.now();
    if (!Number.isFinite(value)) throw new TypeError('DecisionStopwatch needs a finite clock reading.');
    // A clock that steps back never shortens a decision.
    const at = Math.max(value, this.lastAt ?? value);
    this.lastAt = at;
    for (const entry of this.open.values()) {
      const elapsed = at - entry.countedTo;
      if (this.isPaused) entry.pausedMs += elapsed;
      else entry.activeMs += elapsed;
      entry.countedTo = at;
    }
    return at;
  }

  private close(
    seat: TSeat,
    status: DecisionTimingStatus,
    at: number,
  ): DecisionTimingRecord<TSeat, TPhase> | undefined {
    const entry = this.open.get(seat);
    if (!entry) return undefined;
    this.open.delete(seat);
    const record: DecisionTimingRecord<TSeat, TPhase> = {
      ...entry.decision,
      status,
      startedAt: entry.startedAt,
      endedAt: at,
      activeMs: entry.activeMs,
      pausedMs: entry.pausedMs,
    };
    this.done.push(record);
    return { ...record };
  }
}
