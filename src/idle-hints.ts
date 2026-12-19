/**
 * Idle hints for a seat that has a decision to make.
 *
 * {@link createIdleHints} watches the decision a seat is being asked to make
 * and, once the seat has been idle for a while, hands the product one hint for
 * that decision. It only reads: it never submits a command, never touches the
 * room, and holds no match state. It has no DOM dependency; the product
 * decides what counts as activity and how to show the hint.
 */

/** The decision a seat is being asked to make, as the product reads it. */
export interface IdleHintDecision {
  /** Identifies the decision. A new key starts the idle wait again. */
  key: string;
  /** The hint to show, or undefined when there is nothing useful to say yet. */
  message(): string | undefined;
}

/** A hint that is showing. */
export interface IdleHint {
  seat: string;
  key: string;
  message: string;
}

/** Calls `callback` every `ms` milliseconds until the returned function is called. */
export type IdleHintScheduler = (callback: () => void, ms: number) => () => void;

export interface IdleHintsOptions {
  /** The seat to watch. */
  seat: string;
  /** The seat's current decision, or undefined when it has nothing to decide. */
  read(seat: string): IdleHintDecision | undefined;
  /** Show a hint. Called at most once per decision key. */
  onHint(hint: IdleHint): void;
  /** Hide the hint that is showing: after activity, a new decision, or cancel. */
  onClear?(hint: IdleHint): void;
  /** Idle time before a hint, in milliseconds. Defaults to 25 000. */
  idleMs?: number;
  /** How often to look at the decision, in milliseconds. Defaults to 500. */
  checkEveryMs?: number;
  /** When true, no hint is due, for example while the table is hidden. Treated like no decision. */
  suspended?(): boolean;
  /** Monotonic clock in milliseconds. Defaults to `performance.now()`, or `Date.now()`. */
  now?(): number;
  /** Repeating timer. Defaults to `setInterval`. Pass `false` to call `check()` yourself. */
  schedule?: IdleHintScheduler | false;
}

/** A running idle-hint observer. */
export interface IdleHints {
  /** The hint that is showing, if any. */
  readonly hint: IdleHint | undefined;
  /** Report activity from the seat's player: hides the hint and starts the idle wait again. */
  activity(): void;
  /** Look at the decision now. The scheduler calls this on its own. */
  check(): void;
  /** Stop watching and hide the hint. Further calls do nothing. */
  cancel(): void;
}

const defaultNow = (): number => (globalThis.performance ?? Date).now();

const defaultSchedule: IdleHintScheduler = (callback, ms) => {
  const handle = setInterval(callback, ms);
  return () => clearInterval(handle);
};

/**
 * Watch one seat's pending decision and surface a hint after it has been idle.
 *
 * The wait starts at the first check that sees a decision, after any reported
 * activity, and whenever the decision key changes. Each decision key gets at most one
 * hint; activity hides it but does not bring it back for the same decision.
 * If `message()` returns nothing, the observer tries again at the next check.
 */
export function createIdleHints(options: IdleHintsOptions): IdleHints {
  const idleMs = options.idleMs ?? 25_000;
  const checkEveryMs = options.checkEveryMs ?? 500;
  if (!(idleMs >= 0) || !Number.isFinite(idleMs)) throw new RangeError('idleMs must be a finite number of zero or more.');
  if (!(checkEveryMs > 0) || !Number.isFinite(checkEveryMs)) throw new RangeError('checkEveryMs must be a finite positive number.');
  const now = options.now ?? defaultNow;

  let lastActivity = now();
  let key: string | undefined;
  let hintedKey: string | undefined;
  let showing: IdleHint | undefined;
  let cancelled = false;

  const hide = (): void => {
    const hint = showing;
    showing = undefined;
    if (hint) options.onClear?.(hint);
  };
  const restart = (): void => {
    lastActivity = now();
    hide();
  };

  const check = (): void => {
    if (cancelled) return;
    const decision = options.suspended?.() ? undefined : options.read(options.seat);
    if (!decision) {
      if (key !== undefined || showing) restart();
      key = undefined;
      return;
    }
    if (decision.key !== key) {
      restart();
      key = decision.key;
    }
    if (hintedKey === key || now() - lastActivity < idleMs) return;
    const message = decision.message();
    if (message === undefined || message === '') return;
    hintedKey = key;
    showing = { seat: options.seat, key, message };
    options.onHint({ ...showing });
  };

  const stop = options.schedule === false ? undefined : (options.schedule ?? defaultSchedule)(check, checkEveryMs);

  return {
    get hint() {
      return showing && { ...showing };
    },
    activity() {
      if (!cancelled) restart();
    },
    check,
    cancel() {
      if (cancelled) return;
      cancelled = true;
      stop?.();
      hide();
      key = undefined;
      hintedKey = undefined;
    },
  };
}
