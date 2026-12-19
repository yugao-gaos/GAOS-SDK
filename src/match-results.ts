import { advanceTick, type Reducer, type SubmittedAction } from './engine/contracts.js';
import type { SessionView } from './engine/contracts.js';
import { bytesToHex, sha256 } from './engine/commitment.js';
import { stateDigest } from './engine/lockstep.js';
import { canonicalJson, type JsonValue } from './protocol.js';
import { assertSeatOwners, seatOf, type SeatOwners } from './room-host.js';

/**
 * Match results.
 *
 * A hosted match only counts once the service that keeps results has replayed
 * it. This module holds the product-neutral part of that flow:
 *
 * 1. When a room opens, it is bound to one match with its seat owners and the
 *    digest of its opening state. Binding again with the same values changes
 *    nothing; binding with other values is refused.
 * 2. When the match ends, the room's recording is replayed from the opening
 *    with the product's own rules. The final state must reach an outcome and
 *    match the digest the room claimed. A spectator-safe replay can be
 *    captured on the way.
 * 3. Only a verified result is stored, and storing it again is a no-op.
 * 4. Nothing settles before a verified result exists.
 * 5. On the room side, handing the recording over is retried until it lands
 *    and never repeated after it has.
 *
 * Rules, rewards, and storage stay in the product: the SDK calls the
 * product's replay functions and talks to storage through small interfaces.
 */

/* ----------------------------------------------------------------------- */
/* Errors                                                                   */
/* ----------------------------------------------------------------------- */

export type MatchResultErrorCode =
  | 'invalid-binding'
  | 'binding-conflict'
  | 'unbound'
  | 'room-mismatch'
  | 'rejected'
  | 'result-conflict'
  | 'unverified'
  | 'not-seated'
  | 'not-accepted';

/**
 * A refused binding, verification, or settlement. `retryable` says whether the
 * same call can succeed later (for example a result that is not verified yet)
 * or never will (a recording that failed verification).
 */
export class MatchResultError extends Error {
  readonly code: MatchResultErrorCode;
  readonly retryable: boolean;
  readonly reasons: readonly string[];

  constructor(code: MatchResultErrorCode, message: string, options: {
    retryable?: boolean;
    reasons?: readonly string[];
  } = {}) {
    super(message);
    this.name = 'MatchResultError';
    this.code = code;
    this.retryable = options.retryable ?? false;
    this.reasons = [...(options.reasons ?? [])];
  }
}

/* ----------------------------------------------------------------------- */
/* Digests                                                                  */
/* ----------------------------------------------------------------------- */

const encoder = new TextEncoder();

/**
 * SHA-256 hex digest of a state, built on `stateDigest`. Pass a canonical
 * serializer when the state's key order is not stable.
 */
export function matchDigest<TState>(
  state: TState,
  serialize: (state: TState) => string = JSON.stringify,
): string {
  return stateDigest(state, {
    serialize,
    hash: (serialized) => bytesToHex(sha256(encoder.encode(serialized))),
  });
}

/* ----------------------------------------------------------------------- */
/* Binding                                                                  */
/* ----------------------------------------------------------------------- */

/** One room bound to one locked match. */
export interface MatchBinding {
  matchId: string;
  roomId: string;
  /** The player that owns each seat, as the host verified it. */
  owners: Record<string, string>;
  /** Digest of the opening state the room plays from. */
  opening: string;
}

const MAX_ID_LENGTH = 256;

function assertId(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_ID_LENGTH) {
    throw new MatchResultError(
      'invalid-binding',
      `${label} must be a non-empty string of at most ${MAX_ID_LENGTH} characters`,
    );
  }
}

function ownedSeats(owners: SeatOwners): Record<string, string> {
  const result: Record<string, string> = {};
  for (const seat of Object.keys(owners).sort()) {
    const owner = owners[seat];
    if (typeof owner === 'string') result[seat] = owner;
  }
  return result;
}

function sameBinding(left: MatchBinding, right: MatchBinding): boolean {
  return left.matchId === right.matchId
    && left.roomId === right.roomId
    && left.opening === right.opening
    && canonicalJson(ownedSeats(left.owners)) === canonicalJson(ownedSeats(right.owners));
}

/* ----------------------------------------------------------------------- */
/* Spectator capture                                                        */
/* ----------------------------------------------------------------------- */

/** One step of a spectator replay: the fields that changed and those removed. */
export interface SpectatorFrame {
  fields: Record<string, JsonValue>;
  removed: string[];
  events: JsonValue[];
}

/** A spectator-safe replay, captured from public views during verification. */
export interface SpectatorReplay {
  version: 1;
  frames: SpectatorFrame[];
}

export interface SpectatorCapture<TState> {
  /** Record the public view of a state. Returns the frame index. */
  take(state: TState): number;
  finish(): SpectatorReplay;
}

/**
 * Capture a replay that only holds what `view` exposes. Each frame stores the
 * top-level fields that changed since the previous frame, so a reader can
 * play it back without the product's rules. `events` may add the events that
 * are new since the previous state.
 */
export function createSpectatorCapture<TState>(
  view: (state: TState) => Readonly<Record<string, unknown>>,
  events?: (state: TState, previous: TState | undefined) => readonly unknown[],
): SpectatorCapture<TState> {
  const frames: SpectatorFrame[] = [];
  let previousFields: Record<string, string> = {};
  let previousState: TState | undefined;
  let hasPrevious = false;
  let finished = false;
  return {
    take(state) {
      if (finished) throw new Error('This spectator replay is already finished.');
      const fields: Record<string, JsonValue> = {};
      const current: Record<string, string> = {};
      for (const [key, value] of Object.entries(view(state))) {
        if (value === undefined) continue;
        const encoded = JSON.stringify(value);
        if (encoded === undefined) continue;
        current[key] = encoded;
        if (previousFields[key] !== encoded) fields[key] = JSON.parse(encoded) as JsonValue;
      }
      const removed = Object.keys(previousFields).filter((key) => !(key in current));
      const fresh = events?.(state, hasPrevious ? previousState : undefined) ?? [];
      frames.push({
        fields,
        removed,
        events: fresh.map((event) => JSON.parse(JSON.stringify(event) ?? 'null') as JsonValue),
      });
      previousFields = current;
      previousState = state;
      hasPrevious = true;
      return frames.length - 1;
    },
    finish() {
      finished = true;
      return { version: 1, frames: structuredClone(frames) };
    },
  };
}

/** Rebuild the full public view at one frame of a spectator replay. */
export function spectatorViewAt(
  replay: SpectatorReplay,
  frame: number,
): { view: Record<string, JsonValue>; events: JsonValue[] } {
  if (!Number.isSafeInteger(frame) || frame < 0 || frame >= replay.frames.length) {
    throw new RangeError(`frame must be within 0..${replay.frames.length - 1}`);
  }
  const view: Record<string, JsonValue> = {};
  for (let index = 0; index <= frame; index++) {
    const current = replay.frames[index]!;
    for (const key of current.removed) delete view[key];
    Object.assign(view, structuredClone(current.fields));
  }
  return { view, events: structuredClone(replay.frames[frame]!.events) };
}

/* ----------------------------------------------------------------------- */
/* Verification                                                             */
/* ----------------------------------------------------------------------- */

/** What a room hands over at the end of a match. Products may add fields. */
export interface MatchRecording<TInput> {
  inputs: readonly TInput[];
  /** Digest of the final state, as the room computed it. */
  finalDigest: string;
}

/** One replayed step, given to a product observer. */
export interface MatchStep<TState, TInput> {
  index: number;
  input: TInput;
  before: TState;
  after: TState;
  /** Spectator frame recorded for `after`, when a spectator view is captured. */
  frame?: number;
}

/**
 * Collects product facts during one verification (a highlight, a summary).
 * A new observer is created for every verification.
 */
export interface MatchObserver<TState, TInput, TDetails> {
  step?(step: MatchStep<TState, TInput>): void;
  finish(final: TState, context: { steps: number; spectator?: SpectatorReplay }): TDetails | Promise<TDetails>;
}

/** The product's rules, as the verifier needs them. Every function must be deterministic. */
export interface MatchReplayer<
  TRecording extends MatchRecording<TInput>,
  TState,
  TInput,
  TOutcome,
  TDetails = undefined,
> {
  /** Rebuild the opening state from the recording. Throw to reject it. */
  open(recording: TRecording): TState | Promise<TState>;
  /** Apply one recorded input. Throw to reject it. See `tickStep` for reducers. */
  step(state: TState, input: TInput, index: number): TState;
  /** The match outcome, or undefined while the match is still running. */
  outcome(state: TState): TOutcome | undefined;
  /** Digest used for the opening and final states. Defaults to `matchDigest`. */
  digest?(state: TState): string;
  /** Public projection for the spectator replay. Never include hidden information. */
  spectator?(state: TState): Readonly<Record<string, unknown>>;
  /** Public events that are new since `previous`. */
  spectatorEvents?(state: TState, previous: TState | undefined): readonly unknown[];
  observer?(opening: TState, recording: TRecording): MatchObserver<TState, TInput, TDetails>;
}

/** A `step` function that advances a GAOS reducer by one tick per recorded input. */
export function tickStep<TLevel, TState, TView extends SessionView>(
  reducer: Reducer<TLevel, TState, TView>,
): (state: TState, input: SubmittedAction) => TState {
  return (state, input) => advanceTick(reducer, state, [input]);
}

export interface VerifiedMatch<TOutcome, TDetails = undefined> {
  matchId: string;
  roomId: string;
  opening: string;
  final: string;
  outcome: TOutcome;
  /** Number of replayed inputs. */
  steps: number;
  details?: TDetails;
  spectator?: SpectatorReplay;
}

export type MatchVerdict<TOutcome, TDetails = undefined> =
  | ({ status: 'verified' } & VerifiedMatch<TOutcome, TDetails>)
  | { status: 'rejected'; matchId: string; roomId: string; reasons: string[] };

export interface VerifyMatchOptions {
  /** Refuse recordings with more inputs than this. */
  maxInputs?: number;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Replay a recording against its binding and return a verdict. The opening
 * must match the bound digest, no input may follow the outcome, the match
 * must reach an outcome, and the final digest must match the room's claim.
 * Errors thrown by the product's functions reject the recording.
 */
export async function verifyMatch<
  TRecording extends MatchRecording<TInput>,
  TState,
  TInput,
  TOutcome,
  TDetails = undefined,
>(
  binding: MatchBinding,
  recording: TRecording,
  replayer: MatchReplayer<TRecording, TState, TInput, TOutcome, TDetails>,
  options: VerifyMatchOptions = {},
): Promise<MatchVerdict<TOutcome, TDetails>> {
  const reject = (...reasons: string[]): MatchVerdict<TOutcome, TDetails> => ({
    status: 'rejected',
    matchId: binding.matchId,
    roomId: binding.roomId,
    reasons,
  });
  if (!recording || typeof recording !== 'object' || !Array.isArray(recording.inputs)) {
    return reject('recording inputs must be an array');
  }
  if (typeof recording.finalDigest !== 'string' || recording.finalDigest.length === 0) {
    return reject('recording finalDigest must be a non-empty string');
  }
  if (options.maxInputs !== undefined && recording.inputs.length > options.maxInputs) {
    return reject(`recording has ${recording.inputs.length} inputs, more than ${options.maxInputs}`);
  }
  const digest = (state: TState) => (replayer.digest ? replayer.digest(state) : matchDigest(state));
  try {
    const opening: TState = await replayer.open(recording);
    const openingDigest = digest(opening);
    if (openingDigest !== binding.opening) {
      return reject('opening state does not match the bound opening');
    }
    const capture = replayer.spectator
      ? createSpectatorCapture(replayer.spectator.bind(replayer), replayer.spectatorEvents?.bind(replayer))
      : undefined;
    capture?.take(opening);
    const observer = replayer.observer?.(opening, recording);
    let state: TState = opening;
    for (const [index, input] of recording.inputs.entries()) {
      if (replayer.outcome(state) !== undefined) {
        return reject(`input ${index} follows the end of the match`);
      }
      const before = state;
      try {
        state = replayer.step(before, input, index);
      } catch (error) {
        return reject(`input ${index} was refused on replay: ${messageOf(error)}`);
      }
      const frame = capture?.take(state);
      observer?.step?.({ index, input, before, after: state, ...(frame === undefined ? {} : { frame }) });
    }
    const outcome = replayer.outcome(state);
    if (outcome === undefined) return reject('the replayed match has no outcome');
    const final = digest(state);
    if (final !== recording.finalDigest) {
      return reject('final state does not match the recorded final digest');
    }
    const spectator = capture?.finish();
    const details = observer
      ? await observer.finish(state, { steps: recording.inputs.length, ...(spectator ? { spectator } : {}) })
      : undefined;
    return {
      status: 'verified',
      matchId: binding.matchId,
      roomId: binding.roomId,
      opening: openingDigest,
      final,
      outcome,
      steps: recording.inputs.length,
      ...(details === undefined ? {} : { details }),
      ...(spectator ? { spectator } : {}),
    };
  } catch (error) {
    return reject(`replay failed: ${messageOf(error)}`);
  }
}

/* ----------------------------------------------------------------------- */
/* Storage                                                                  */
/* ----------------------------------------------------------------------- */

/**
 * Where bindings and verified results are kept. Both writes are
 * insert-if-absent: they keep an existing row unchanged and return what is
 * stored, so the caller can tell a repeat from a conflict. Over SQL this is
 * an `INSERT ... ON CONFLICT DO NOTHING` followed by a read in one batch.
 */
export interface MatchResultStore<TOutcome, TDetails = undefined> {
  bind(binding: MatchBinding): Promise<MatchBinding>;
  binding(matchId: string): Promise<MatchBinding | undefined>;
  record(result: VerifiedMatch<TOutcome, TDetails>): Promise<VerifiedMatch<TOutcome, TDetails>>;
  result(matchId: string): Promise<VerifiedMatch<TOutcome, TDetails> | undefined>;
}

export class InMemoryMatchResultStore<TOutcome, TDetails = undefined>
implements MatchResultStore<TOutcome, TDetails> {
  private readonly bindings = new Map<string, MatchBinding>();
  private readonly results = new Map<string, VerifiedMatch<TOutcome, TDetails>>();

  async bind(binding: MatchBinding): Promise<MatchBinding> {
    if (!this.bindings.has(binding.matchId)) this.bindings.set(binding.matchId, structuredClone(binding));
    return structuredClone(this.bindings.get(binding.matchId)!);
  }

  async binding(matchId: string): Promise<MatchBinding | undefined> {
    const stored = this.bindings.get(matchId);
    return stored === undefined ? undefined : structuredClone(stored);
  }

  async record(result: VerifiedMatch<TOutcome, TDetails>): Promise<VerifiedMatch<TOutcome, TDetails>> {
    if (!this.results.has(result.matchId)) this.results.set(result.matchId, structuredClone(result));
    return structuredClone(this.results.get(result.matchId)!);
  }

  async result(matchId: string): Promise<VerifiedMatch<TOutcome, TDetails> | undefined> {
    const stored = this.results.get(matchId);
    return stored === undefined ? undefined : structuredClone(stored);
  }
}

/* ----------------------------------------------------------------------- */
/* Service                                                                  */
/* ----------------------------------------------------------------------- */

export interface BindMatchInput<TState> {
  matchId: string;
  roomId: string;
  owners: SeatOwners;
  /** Every seat at the table; each owned seat must be one of them. */
  seats: readonly string[];
  /** The opening state. Only its digest is stored. */
  opening: TState;
}

export interface VerifiedSettlement<TOutcome, TDetails = undefined> {
  binding: MatchBinding;
  result: VerifiedMatch<TOutcome, TDetails>;
  /** The seat of `player`, when one was given. */
  seat?: string;
}

export interface SettlementGateOptions<TOutcome, TDetails = undefined> {
  /** Only a player who owned a seat in the match may settle. */
  player?: string;
  /** Product condition on the verified result, such as a winning outcome. */
  accept?: (result: VerifiedMatch<TOutcome, TDetails>) => boolean;
}

/**
 * Return the binding and verified result of a match, or throw when nothing
 * may settle yet. Settlement code calls this, or `MatchResults.settle`,
 * before granting anything.
 */
export async function requireVerifiedMatch<TOutcome, TDetails = undefined>(
  store: MatchResultStore<TOutcome, TDetails>,
  matchId: string,
  options: SettlementGateOptions<TOutcome, TDetails> = {},
): Promise<VerifiedSettlement<TOutcome, TDetails>> {
  const [binding, result] = await Promise.all([store.binding(matchId), store.result(matchId)]);
  if (binding === undefined || result === undefined) {
    throw new MatchResultError('unverified', `Match ${matchId} has no verified result yet.`, { retryable: true });
  }
  if (result.roomId !== binding.roomId || result.opening !== binding.opening) {
    throw new MatchResultError('result-conflict', `Match ${matchId} has a result for another room or opening.`);
  }
  let seat: string | undefined;
  if (options.player !== undefined) {
    seat = seatOf(binding.owners, options.player);
    if (seat === undefined) {
      throw new MatchResultError('not-seated', `This player had no seat in match ${matchId}.`);
    }
  }
  if (options.accept && !options.accept(structuredClone(result))) {
    throw new MatchResultError('not-accepted', `Match ${matchId} does not meet the settlement condition.`);
  }
  return { binding, result, ...(seat === undefined ? {} : { seat }) };
}

export interface MatchResultsOptions extends VerifyMatchOptions {}

/** Binds rooms to matches, verifies recordings, and gates settlement. */
export class MatchResults<
  TRecording extends MatchRecording<TInput>,
  TState,
  TInput,
  TOutcome,
  TDetails = undefined,
> {
  constructor(
    private readonly store: MatchResultStore<TOutcome, TDetails>,
    private readonly replayer: MatchReplayer<TRecording, TState, TInput, TOutcome, TDetails>,
    private readonly options: MatchResultsOptions = {},
  ) {}

  /** The digest of a state, as this service compares it. */
  digest(state: TState): string {
    return this.replayer.digest ? this.replayer.digest(state) : matchDigest(state);
  }

  /**
   * Bind a room to a match. Binding again with the same room, owners, and
   * opening returns the stored binding; anything else is refused.
   */
  async bind(input: BindMatchInput<TState>): Promise<MatchBinding> {
    assertId(input.matchId, 'matchId');
    assertId(input.roomId, 'roomId');
    try {
      assertSeatOwners(input.owners, input.seats);
    } catch (error) {
      throw new MatchResultError('invalid-binding', messageOf(error));
    }
    const binding: MatchBinding = {
      matchId: input.matchId,
      roomId: input.roomId,
      owners: ownedSeats(input.owners),
      opening: this.digest(input.opening),
    };
    const stored = await this.store.bind(binding);
    if (!sameBinding(stored, binding)) {
      throw new MatchResultError('binding-conflict', `Match ${input.matchId} is bound to another room, roster, or opening.`);
    }
    return stored;
  }

  /** Replay a recording without storing anything. */
  async verify(matchId: string, roomId: string, recording: TRecording): Promise<MatchVerdict<TOutcome, TDetails>> {
    const binding = await this.boundRoom(matchId, roomId);
    return verifyMatch(binding, recording, this.replayer, this.options);
  }

  /**
   * Verify a recording and store its result. A repeat with the same final
   * state returns the stored result. A rejected recording, or one that
   * contradicts a stored result, throws a non-retryable `MatchResultError`.
   */
  async finish(matchId: string, roomId: string, recording: TRecording): Promise<VerifiedMatch<TOutcome, TDetails>> {
    const verdict = await this.verify(matchId, roomId, recording);
    if (verdict.status === 'rejected') {
      throw new MatchResultError('rejected', `Recording for match ${matchId} failed verification.`, {
        reasons: verdict.reasons,
      });
    }
    const { status: _status, ...result } = verdict;
    const stored = await this.store.record(result as VerifiedMatch<TOutcome, TDetails>);
    if (stored.roomId !== result.roomId || stored.opening !== result.opening || stored.final !== result.final) {
      throw new MatchResultError('result-conflict', `Match ${matchId} already has a different verified result.`);
    }
    return stored;
  }

  /** The stored verified result, if any. */
  result(matchId: string): Promise<VerifiedMatch<TOutcome, TDetails> | undefined> {
    return this.store.result(matchId);
  }

  /** Run `settle` only once the match has a verified result that meets `options`. */
  async settle<T>(
    matchId: string,
    settle: (verified: VerifiedSettlement<TOutcome, TDetails>) => T | Promise<T>,
    options: SettlementGateOptions<TOutcome, TDetails> = {},
  ): Promise<T> {
    return settle(await requireVerifiedMatch(this.store, matchId, options));
  }

  private async boundRoom(matchId: string, roomId: string): Promise<MatchBinding> {
    const binding = await this.store.binding(matchId);
    if (binding === undefined) {
      throw new MatchResultError('unbound', `Match ${matchId} is not bound to a room.`, { retryable: true });
    }
    if (binding.roomId !== roomId) {
      throw new MatchResultError('room-mismatch', `Match ${matchId} is bound to another room.`);
    }
    return binding;
  }
}

/* ----------------------------------------------------------------------- */
/* Submitting once, with retries                                            */
/* ----------------------------------------------------------------------- */

export type SubmissionStatus = 'pending' | 'submitted' | 'failed';

/** What the room remembers about one hand-over. */
export interface SubmissionRecord<TReceipt = unknown> {
  key: string;
  status: SubmissionStatus;
  /** Number of attempts made so far. */
  attempts: number;
  receipt?: TReceipt;
  lastError?: string;
  /** UTC milliseconds of the scheduled retry. */
  nextAttemptAt?: number;
  /** UTC milliseconds of the successful attempt. */
  submittedAt?: number;
}

/** Durable state for submissions, such as a Durable Object's storage. */
export interface SubmissionStore<TReceipt = unknown> {
  get(key: string): SubmissionRecord<TReceipt> | undefined | Promise<SubmissionRecord<TReceipt> | undefined>;
  put(record: SubmissionRecord<TReceipt>): void | Promise<void>;
}

export class InMemorySubmissionStore<TReceipt = unknown> implements SubmissionStore<TReceipt> {
  private readonly records = new Map<string, SubmissionRecord<TReceipt>>();
  get(key: string): SubmissionRecord<TReceipt> | undefined {
    const record = this.records.get(key);
    return record === undefined ? undefined : structuredClone(record);
  }
  put(record: SubmissionRecord<TReceipt>): void {
    this.records.set(record.key, structuredClone(record));
  }
}

export interface RetryPolicy {
  /** Delay after the first failure. Defaults to 30 seconds. */
  initialDelayMs?: number;
  /** Growth per further failure. Defaults to 2. */
  factor?: number;
  /** Longest delay. Defaults to 15 minutes. */
  maxDelayMs?: number;
  /** Stop after this many attempts and mark the submission failed. Defaults to no limit. */
  maxAttempts?: number;
}

/** Delay before the next attempt after `failures` failed attempts (1 or more). */
export function retryDelay(policy: RetryPolicy, failures: number): number {
  const initial = policy.initialDelayMs ?? 30_000;
  const factor = policy.factor ?? 2;
  const max = policy.maxDelayMs ?? 15 * 60_000;
  if (!Number.isFinite(initial) || initial < 0 || !Number.isFinite(factor) || factor < 1
    || !Number.isFinite(max) || max < initial) {
    throw new RangeError('Invalid retry policy');
  }
  if (!Number.isSafeInteger(failures) || failures < 1) throw new RangeError('failures must be at least 1');
  return Math.min(max, initial * factor ** (failures - 1));
}

export type SubmitOutcome<TReceipt = unknown> =
  | { status: 'submitted'; receipt: TReceipt; attempts: number; repeated: boolean }
  | { status: 'retrying'; attempts: number; nextAttemptAt: number; error: string }
  | { status: 'failed'; attempts: number; error: string };

export interface ResultSubmitterOptions<TReceipt> {
  /** One key per hand-over, for example `bind` and `finish`. */
  key: string;
  store: SubmissionStore<TReceipt>;
  /** Hand the result over. Throw on failure. The receiving side must be idempotent. */
  submit: () => Promise<TReceipt>;
  /** Arrange for `run()` to be called again at `at`, such as a storage alarm. */
  schedule?: (at: number) => void | Promise<void>;
  retry?: RetryPolicy;
  now?: () => number;
  /** Errors that no retry can fix. Defaults to errors whose `retryable` is false. */
  isPermanent?: (error: unknown) => boolean;
}

const MAX_ERROR_LENGTH = 500;

function defaultIsPermanent(error: unknown): boolean {
  return typeof error === 'object' && error !== null
    && (error as { retryable?: unknown }).retryable === false;
}

/**
 * Hands one result over until it lands, and never again after it has. A
 * failed attempt is stored and a retry scheduled; a permanent failure stops
 * retrying. Concurrent calls on one instance share one attempt.
 */
export class ResultSubmitter<TReceipt = unknown> {
  private inFlight: Promise<SubmitOutcome<TReceipt>> | undefined;
  private readonly now: () => number;
  private readonly isPermanent: (error: unknown) => boolean;

  constructor(private readonly options: ResultSubmitterOptions<TReceipt>) {
    if (typeof options.key !== 'string' || options.key.length === 0) {
      throw new TypeError('submission key must be a non-empty string');
    }
    retryDelay(options.retry ?? {}, 1);
    this.now = options.now ?? (() => Date.now());
    this.isPermanent = options.isPermanent ?? defaultIsPermanent;
  }

  /** The stored record, if any attempt was made. */
  async record(): Promise<SubmissionRecord<TReceipt> | undefined> {
    return this.options.store.get(this.options.key);
  }

  /** Attempt the hand-over unless it already landed or failed for good. */
  run(): Promise<SubmitOutcome<TReceipt>> {
    this.inFlight ??= this.attempt().finally(() => { this.inFlight = undefined; });
    return this.inFlight;
  }

  private async attempt(): Promise<SubmitOutcome<TReceipt>> {
    const { key, store } = this.options;
    const previous = await store.get(key);
    if (previous?.status === 'submitted') {
      return { status: 'submitted', receipt: previous.receipt as TReceipt, attempts: previous.attempts, repeated: true };
    }
    if (previous?.status === 'failed') {
      return { status: 'failed', attempts: previous.attempts, error: previous.lastError ?? 'failed' };
    }
    const attempts = (previous?.attempts ?? 0) + 1;
    let receipt: TReceipt;
    try {
      receipt = await this.options.submit();
    } catch (error) {
      const message = messageOf(error).slice(0, MAX_ERROR_LENGTH);
      const policy = this.options.retry ?? {};
      if (this.isPermanent(error) || (policy.maxAttempts !== undefined && attempts >= policy.maxAttempts)) {
        await store.put({ key, status: 'failed', attempts, lastError: message });
        return { status: 'failed', attempts, error: message };
      }
      const nextAttemptAt = this.now() + retryDelay(policy, attempts);
      await store.put({ key, status: 'pending', attempts, lastError: message, nextAttemptAt });
      await this.options.schedule?.(nextAttemptAt);
      return { status: 'retrying', attempts, nextAttemptAt, error: message };
    }
    await store.put({ key, status: 'submitted', attempts, receipt, submittedAt: this.now() });
    return { status: 'submitted', receipt, attempts, repeated: false };
  }
}
