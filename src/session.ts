import {
  PROTOCOL_ID,
  PROTOCOL_VERSION,
  assertJsonValue,
  canonicalJson,
  collectIntent,
  createIntentWindow,
  isParticipantId,
  IntentCollectionError,
  makeTickId,
  validateIntentSubmission,
  type CollectedIntent,
  type CommandSubmission,
  type IntentWindow,
  type JsonObject,
  type JsonValue,
  type SubmissionIntegrityReservation,
} from './protocol.js';
export { IntentCollectionError };
export { createTickRate } from './engine/ticks.js';
export type {
  CommandSubmission,
  IntentErrorCode,
  JsonObject,
  JsonValue,
} from './protocol.js';
export type { Dmath } from './engine/dmath.js';
export type {
  Reducer,
  ReplayMetrics,
  SessionView,
  SubmittedAction,
  TickView,
} from './engine/contracts.js';
export type {
  ReplayArtifact,
  ReplayGameRef,
  ReplaySeedPolicy,
} from './engine/replay-format.js';
export type {
  TickRate,
} from './engine/ticks.js';
export type {
  TranscriptVisibility,
} from './engine/replay.js';
import {
  COMMITMENT_SCHEME,
  assertCommitmentEnvelope,
  createCommitmentHash,
  sha256,
  type CommitmentEnvelope,
  type RevealEnvelope,
} from './engine/commitment.js';
import type { Dmath } from './engine/dmath.js';
import {
  advanceTick,
  replayMetricsFor,
  type Reducer,
  type ReplayMetrics,
  type SessionView,
  type SubmittedAction,
  type TickView,
} from './engine/contracts.js';
import {
  GAOS_REPLAY_DERIVED_SEEDS,
  GAOS_TIMEOUT_POLICY_REF,
  createReplayArtifact,
  type ReplayArtifact,
  type ReplayGameRef,
  type ReplayRecord,
  type ReplayResolutionInput,
  type ReplaySeedPolicy,
  type ReplayTickTimeoutPolicy,
  type ReplayTimeoutContext,
} from './engine/replay-format.js';
import { fnv1a } from './engine/random.js';
import {
  runLevelSeed,
  type TranscriptVisibility,
} from './engine/replay.js';
import {
  SUBMISSION_SIGNATURE_SCHEME,
  signatureBytesFromBase64,
  submissionRosterHashV1,
  type SubmissionSeatKey,
  type SubmissionSignaturePolicy,
} from './engine/submission-signatures.js';
import type { TickRate } from './engine/ticks.js';
import {
  applyJsonPatch,
  createBoundedValidatedJsonPatch,
  createJsonPatch,
  isJsonProjection,
  type JsonPatchOperation,
} from './observation-codec.js';
export { applyJsonPatch, createJsonPatch, isJsonProjection };
export type { JsonPatchOperation };

export interface SessionLimits {
  /** Maximum distance a tick target may be ahead of the open tick. */
  maxFutureTicks?: number;
  /** Maximum ticks resolved by one `prepareAdvance` call. */
  maxCatchUpTicks?: number;
  /** Receipts retained per seat, measured in resolved windows. */
  receiptRetention?: number;
  /** Maximum canonical bytes accepted by one extension record. */
  maxExtensionBytes?: number;
  /** Resolved ticks between audit checkpoint events. */
  checkpointInterval?: number;
  /** Maximum distinct objects in one immutable checkpoint graph. */
  maxCheckpointObjects?: number;
  /** Maximum unresolved commitments retained for one seat. */
  maxOpenCommitmentsPerSeat?: number;
}

export interface SessionStateIsolation<TState> {
  fork(state: TState): TState;
  discard?(draft: TState): void;
  retire?(previous: TState): void;
}

export interface MutableStateIsolationOptions<TState, TSnapshot> {
  /** Capture every mutable part of the runtime, including queued work. */
  capture(state: TState): TSnapshot;
  /** Restore even when the reducer threw before advancing its tick. */
  restore(state: TState, snapshot: TSnapshot): void;
  /** Snapshot cleanup must not throw. */
  release?(snapshot: TSnapshot): void;
}

/**
 * Adapt an in-place runtime to the kernel's transaction boundary. Use with
 * SessionKernelHost (or an equivalent serialized prepare/persist/commit lane).
 * A draft aliases its live runtime, so concurrent open preparations and direct
 * runtime reads during persistence are not supported. The kernel's published
 * observations remain isolated. Product reducers must return that same runtime.
 */
export function createMutableStateIsolation<TState, TSnapshot>(
  options: MutableStateIsolationOptions<TState, TSnapshot>,
): SessionStateIsolation<TState> {
  let mark: { state: TState; snapshot: TSnapshot } | undefined;
  return {
    fork(state) {
      if (mark && mark.state !== state) {
        throw new TypeError('mutable isolation cannot share a transaction across runtimes');
      }
      mark ??= { state, snapshot: options.capture(state) };
      return state;
    },
    discard() {
      if (!mark) return;
      const previous = mark;
      options.restore(previous.state, previous.snapshot);
      mark = undefined;
      options.release?.(previous.snapshot);
    },
    retire() {
      if (!mark) return;
      const previous = mark;
      mark = undefined;
      options.release?.(previous.snapshot);
    },
  };
}

export interface SessionCheckpointCodec<TState> {
  id: string;
  version: string;
  encode(state: TState): JsonValue;
  decode(value: JsonValue): TState;
}

/**
 * Permanent session identities move to host storage when the live kernel is
 * compacted. Lookups remain synchronous because the kernel itself is
 * synchronous; hosts preflight or cache the durable answer before entering it.
 */
export interface SessionHistoryLookup {
  gameplaySubmission(participantId: string, submissionId: string): boolean;
  interestCommand(participantId: string, submissionId: string): string | undefined;
  saltIdentity(salt: string): string | undefined;
  controlTransition?(participantId: string, controlId: string): string | undefined;
  hostControlTransition?(actorId: string, controlId: string): string | undefined;
}

interface KernelCheckpointReceipt {
  key: string;
  canonicalCommand: string;
  tickId: string;
  receipt: CommandReceipt;
  cursor: number;
}

interface KernelCheckpointView {
  seat: string;
  view: unknown;
  canonical: string;
  revision: number;
}

interface KernelCheckpointInterest {
  key: string;
  participantId: string;
  scopeId: string;
  declared: boolean;
  declaration: JsonValue;
  view: unknown;
  canonical: string;
  patchBackoffRemaining: number;
  patchBackoffWindow: number;
}

interface KernelCheckpointControl {
  key: string;
  canonicalControl: string;
  receipt: ControlTransitionReceipt;
}

interface KernelCheckpointHostControl {
  key: string;
  canonicalControl: string;
  receipt: HostControlTransitionReceipt;
}

interface RetainedRejection {
  transitionRevision: number;
  tick: number;
  participantId: string;
  submissionId: string;
  code: 'commit_mismatch';
}

export interface KernelCheckpoint<TLevel = unknown, TCommand extends JsonValue = JsonValue> {
  format: 'gaos.kernel-checkpoint';
  formatVersion: '1.0';
  header: SessionHeader<TLevel>;
  codec: { id: string; version: string };
  watermark: {
    transitionRevision: number;
    cursor: number;
    tick: number;
    lastCheckpointTick: number;
  };
  reducerState: JsonValue;
  window: IntentWindow<TCommand>;
  protocol: {
    receipts: KernelCheckpointReceipt[];
    expiredReceiptKeys: string[];
    views: KernelCheckpointView[];
    commitments: Array<{
      key: string;
      value: {
        envelope: CommitmentEnvelope;
        seat: string;
        windowRef: number;
        revealed: boolean;
      };
    }>;
    nextCommitmentIds: Array<[string, number]>;
    seenSalts: Array<[string, string]>;
    interests: KernelCheckpointInterest[];
    /** Per-seat/scope delivery counters; absent in legacy checkpoints. */
    observationRevisions?: Array<[string, number]>;
    controls?: KernelCheckpointControl[];
    hostControls?: KernelCheckpointHostControl[];
    intentActions?: Array<[string, SubmittedAction]>;
    rejections: RetainedRejection[];
    historicalSubmissionKeys: string[];
    historicalInterestCommands: Array<[string, string]>;
  };
  retentionFloor: number;
  stateDigest: number;
  integrityDigest: string;
}

export interface SnapshotResyncRequired {
  status: 'resync_required';
  requestedTransitionRevision: number;
  retentionFloor: number;
  currentTransitionRevision: number;
}

export type SnapshotResult<TView> = ObservationDelta<TView> | SnapshotResyncRequired;

export interface CompactionConfirmation {
  checkpointDigest: string;
  checkpointDurablyCommitted: true;
  historyDurablyCommitted: true;
}

/**
 * Observation delivery tuning. Every option trades **CPU against bandwidth**;
 * the defaults suit a small table. See the "Tuning observation delivery"
 * section of the sessions and integrity guide for measured effects, and run
 * `npm run observations:benchmark` against your own views before changing any
 * of them.
 *
 * The one shape the defaults do not decide well is a **large table with light
 * per-tick churn**: patches win hugely on bytes there and never trigger
 * backoff, so they hold ~2× the encode CPU indefinitely. A CPU-bound host at
 * that shape usually wants `patchStrategy: 'never'` plus transport compression.
 */
export interface ObservationCodecV2Options {
  version: 'v2';
  /**
   * `adaptive` probes patches and temporarily backs off after a snapshot wins.
   * `never` emits v2 snapshot/unchanged bodies without walking a diff.
   * Default `adaptive`.
   */
  patchStrategy?: 'adaptive' | 'never';
  /**
   * Initial changed observations to emit as snapshots after a probe loses.
   * Repeated losses double the window. Default 8; set to 0 to always probe.
   */
  patchBackoffTicks?: number;
  /**
   * Maximum exponential backoff window. Defaults to at least 32 and never
   * below `patchBackoffTicks`.
   */
  maxPatchBackoffTicks?: number;
  /**
   * Abandon the diff once it exceeds this many operations. Default 2048.
   * Lower it to cap the cost of walks that were never going to pay; the
   * penalty is that large-but-genuine patches degrade to snapshots.
   */
  maxOperations?: number;
  /**
   * Reject a patch whose canonical form exceeds this many bytes. Default
   * 65536. Same trade as `maxOperations`, measured in bytes rather than ops.
   */
  maxBytes?: number;
  /**
   * Minimum snapshot:patch size ratio required to ship a patch. Default 4.
   *
   * A pure "is the patch smaller" test takes any marginal byte win at any CPU
   * price: measured at 500 entities with every entity moving, a patch 7 %
   * smaller than the snapshot cost 15.02 ms against the snapshot's 2.81 ms.
   * Patching is only worth its CPU when it wins by a wide margin, so the
   * default demands one. Set to 1 to restore the pure byte comparison.
   */
  minReduction?: number;
}

export interface CommandContext {
  readonly sessionId: string;
  readonly participantId: string;
  readonly submissionId: string;
  readonly cursor: number;
  readonly tick: number;
}

export type CommandEffect<TState> =
  | {
      kind: 'interaction';
      state: TState;
    }
  | {
      kind: 'intent';
      action: SubmittedAction;
    };

export type ClassifyCommand<
  TState,
  TCommand extends JsonValue,
> = (
  state: TState,
  command: TCommand,
  context: CommandContext,
) => CommandEffect<TState>;

export interface ControlTransitionContext {
  readonly sessionId: string;
  readonly participantId: string;
  readonly controlId: string;
  readonly cursor: number;
  readonly tick: number;
}

export interface ControlTransitionInput {
  participantId: string;
  /** Stable idempotency key within this seat. */
  controlId: string;
  control: JsonValue;
}

export interface ControlTransitionReceipt {
  status: 'accepted' | 'duplicate';
  participantId: string;
  controlId: string;
  transitionRevision: number;
  cursor: number;
  tick: number;
}

export interface HostControlTransitionInput {
  /** Actual authenticated host principal; never a gameplay seat assignment. */
  actorId: string;
  controlId: string;
  control: JsonValue;
}

export interface HostControlTransitionContext {
  readonly sessionId: string;
  readonly actorId: string;
  readonly controlId: string;
  readonly cursor: number;
  readonly tick: number;
}

export interface HostControlTransitionReceipt {
  status: 'accepted' | 'duplicate';
  actorId: string;
  controlId: string;
  transitionRevision: number;
  cursor: number;
  tick: number;
}

export type HostControlTransitionReducer<TState> = (
  state: TState, control: JsonValue, context: HostControlTransitionContext,
) => TState;

export type ControlTransitionReducer<TState> = (
  state: TState,
  control: JsonValue,
  context: ControlTransitionContext,
) => TState;

/** Preserve state inference when declaring a control reducer separately. */
export function defineControlTransition<TState>(
  reducer: ControlTransitionReducer<TState>,
): ControlTransitionReducer<TState> {
  return reducer;
}

export interface InterestContext {
  readonly sessionId: string;
  readonly participantId: string;
  readonly scopeId: string;
  readonly cursor: number;
  readonly tick: number;
  readonly declaration: JsonValue;
}

export interface InterestPolicy<TView> {
  narrowView(view: TView, context: InterestContext): TView;
  maxScopesPerSeat?: number;
}

export interface InterestSubmission extends SubmissionIntegrityReservation {
  protocol: typeof PROTOCOL_ID;
  protocolVersion: typeof PROTOCOL_VERSION;
  sessionId: string;
  tickId: string;
  revision: number;
  participantId: string;
  submissionId: string;
  scopeId: string;
  declaration: JsonValue;
}

export interface SessionKernelOptions<
  TLevel,
  TState,
  TCommand extends JsonValue,
  TView extends SessionView,
> {
  sessionId: string;
  game: ReplayGameRef;
  levelId: string;
  levelVersion?: string | number;
  reducer: Reducer<TLevel, TState, TView>;
  level: TLevel;
  seed: number;
  seedPolicy: ReplaySeedPolicy;
  seats: readonly string[];
  cadence:
    | { mode: 'turns' }
    | { mode: 'ticks'; rate: TickRate };
  commandToAction?(command: TCommand, context: CommandContext): SubmittedAction;
  // State is deliberately erased so spreading options while replacing the
  // reducer remains source-compatible, matching applyControlTransition.
  classifyCommand?: ClassifyCommand<any, TCommand>;
  /**
   * Optional reducer lane for modal, ready-state, and other seat controls.
   * It updates durable reducer state and observations without advancing the
   * gameplay cursor or tick.
   */
  // Erased here so spreading options while replacing `reducer` with another
  // state type remains source-compatible. Use `defineControlTransition` for
  // state inference when declaring the callback.
  applyControlTransition?: ControlTransitionReducer<any>;
  /** Authenticated host principals use a separate lane from gameplay seats. */
  applyHostControlTransition?: HostControlTransitionReducer<any>;
  /**
   * Required host timestamp policy. A provider returns UTC epoch
   * milliseconds (`Date.now()` is suitable; `performance.now()` is not).
   * Use `'none'` for byte-reproducible transcripts with no timestamp field.
   * Ordering always uses tick/cursor/transitionRevision, never this clock.
   */
  hostTime: (() => number) | 'none';
  /**
   * Opaque v0.19 reservation in unsigned sessions. Signed v1.2 sessions
   * assign tick-bounded semantics to `{ mode: 'ticks', windowTicks: N }`.
   */
  timeoutPolicy?: JsonObject | ReplayTickTimeoutPolicy;
  /** Pure, versioned adapter used to derive every timeout system action. */
  timeoutToAction?: {
    bivarianceHack(
      context: ReplayTimeoutContext<TLevel>,
      timeout: TimeoutInput,
    ): SubmittedAction;
  }['bivarianceHack'];
  /** RFC-010 key roster. Supplying it opts finalized artifacts into v1.2. */
  seatKeys?: readonly SubmissionSeatKey[];
  /** Required with `seatKeys`; fixes the complete signing construction. */
  signaturePolicy?: SubmissionSignaturePolicy;
  dmath?: Dmath;
  limits?: SessionLimits;
  stateIsolation?: SessionStateIsolation<TState>;
  checkpointCodec?: SessionCheckpointCodec<TState>;
  historyLookup?: SessionHistoryLookup;
  /**
   * Mandatory v2 observation delivery. Adaptive bounded patches are the
   * default; use `patchStrategy: 'never'` for v2 snapshots without diff CPU.
   */
  observationCodec?: ObservationCodecV2Options;
  /** Product projection applied only after the seat's partitioned view exists. */
  interest?: InterestPolicy<TView>;
}

export interface SessionHeader<TLevel = unknown> {
  /** Required to resume non-player controls; legacy sessions remain legacy. */
  hostControl?: 'gaos.host-control.v1';
  sessionId: string;
  game: ReplayGameRef;
  levelId: string;
  levelVersion?: string | number;
  level: TLevel;
  seed: number;
  seedPolicy: ReplaySeedPolicy;
  seats: readonly string[];
  cadence:
    | { mode: 'turns' }
    | { mode: 'ticks'; ticksPerSecond: number };
  timeoutPolicy?: JsonObject | ReplayTickTimeoutPolicy;
  seatKeys?: readonly SubmissionSeatKey[];
  signaturePolicy?: SubmissionSignaturePolicy;
  dmath?: {
    algorithm: string;
    backend: 'js' | 'wasm';
  };
}

interface SessionEventBase {
  eventId: string;
  transitionRevision: number;
  /** Advisory host UTC milliseconds; never reducer input or authentication evidence. */
  hostTime?: number;
}

export interface CanonicalInput extends SubmissionIntegrityReservation {
  participantId: string | null;
  submissionId: string | null;
  canonicalCommand?: string;
  cursor?: number;
  action: SubmittedAction;
}

export type SessionEvent =
  | (SessionEventBase & {
    kind: 'interaction';
    tick: number;
    cursor: number;
    participantId: string;
    submissionId: string;
    command: JsonValue;
    canonicalCommand: string;
    clientTime?: number;
    prevChainHash?: string;
    sig?: string;
  })
  | (SessionEventBase & {
    kind: 'intent-accepted';
    tick: number;
    revision: number;
    participantId: string;
    submissionId: string;
    command: JsonValue;
    canonicalCommand: string;
    /** Frozen at acceptance; absent only on historical pre-RFC-020 logs. */
    action?: SubmittedAction;
    clientTime?: number;
    prevChainHash?: string;
    sig?: string;
  })
  | (SessionEventBase & {
    kind: 'resolution';
    tick: number;
    cursor: number;
    cause: 'complete' | 'timeout' | 'tick';
    consumed: ReadonlyArray<{
      participantId: string;
      submissionId: string;
    }>;
    inputs: readonly CanonicalInput[];
    /** Exact host-derived input for a timeout resolution. */
    systemInput?: CanonicalInput;
    result: {
      status: 'playing' | 'won' | 'failed' | 'ended';
      stars: number | null;
      actionsUsed: number;
    };
  })
  | (SessionEventBase & {
    kind: 'timeout';
    tick: number;
    timeoutId: string;
    windowRef: number;
    participantId: string | null;
    /** Why the host concluded that the seat would not respond. */
    reason: string;
    /** v1.2 uses the fixed `header.timeoutPolicy` reference. */
    timeoutPolicyRef?: string;
  })
  | (SessionEventBase & {
    kind: 'extension';
    tick: number;
    lane: string;
    record: JsonObject;
  })
  | (SessionEventBase & {
    kind: 'control-transition';
    tick: number;
    cursor: number;
    participantId: string;
    controlId: string;
    control: JsonValue;
    canonicalControl: string;
    /** Absent only on historical control events. */
    result?: { status: 'playing' | 'won' | 'failed' | 'ended'; stars: number | null; actionsUsed: number };
  })
  | (SessionEventBase & {
    kind: 'host-control-transition';
    tick: number;
    cursor: number;
    actorId: string;
    controlId: string;
    control: JsonValue;
    canonicalControl: string;
    result: { status: 'playing' | 'won' | 'failed' | 'ended'; stars: number | null; actionsUsed: number };
  })
  | (SessionEventBase & {
    kind: 'interest';
    tick: number;
    cursor: number;
    participantId: string;
    submissionId: string;
    scopeId: string;
    declaration: JsonValue;
    canonicalCommand: string;
    clientTime?: number;
    prevChainHash?: string;
    sig?: string;
  })
  | (SessionEventBase & {
    kind: 'seat-signature';
    tick: number;
    participantId: string;
    clientTime: number;
    prevChainHash: string;
    sig: string;
  })
  | (SessionEventBase & {
    kind: 'checkpoint';
    tick: number;
    digest: number;
  })
  | (SessionEventBase & {
    kind: 'rejection';
    code: 'commit_mismatch';
    tick: number;
    participantId: string;
    submissionId: string;
    commitmentId: number;
    scheme: typeof COMMITMENT_SCHEME;
    attemptedReveal: {
      salt: string;
      payload: JsonValue;
    };
    /** RFC-010 reservation for the rejected signed command. */
    canonicalCommand?: string;
    /** RFC-010 reservation for the rejected command cursor. */
    cursor?: number;
    clientTime?: number;
    prevChainHash?: string;
    sig?: string;
  });

type RawSessionEvent = SessionEvent extends infer T
  ? T extends SessionEvent
    ? Omit<T, keyof SessionEventBase>
    : never
  : never;

export interface SessionTranscript<TLevel = unknown> {
  header: SessionHeader<TLevel>;
  events: readonly SessionEvent[];
}

export interface ObservationDelta<TView = TickView<unknown, unknown>> {
  seat: string;
  /** Named delivery scope. Defaults to the seat id for compatibility. */
  scopeId?: string;
  /** Scope declaration that makes omission distinguishable from no change. */
  interest?: { declaration: JsonValue };
  /** Durable transition watermark used to resume rejection delivery. */
  transitionRevision: number;
  /** Dense envelope counter within this seat/scope, including rejections. */
  observationRevision?: number;
  viewRevision: number;
  tick: number;
  codec: 'v2';
  /** How this envelope was produced. Absent is read as `resolution`. */
  origin?: 'resolution' | 'snapshot' | 'interest' | 'control' | 'interaction';
  /**
   * Applied user inputs in canonical reducer order for this view revision.
   * A reconnect snapshot applies no new input and therefore carries `[]`.
   */
  acknowledgements: readonly ObservationAcknowledgement[];
  /** Rejected identities ordered within this durable transition. */
  rejections: readonly ObservationRejectionNotice[];
  body:
    | { kind: 'snapshot'; view: TView }
    | { kind: 'patch'; operations: readonly JsonPatchOperation[] }
    | { kind: 'unchanged' };
  /** Diagnostic only; not authentication or anti-cheat evidence. */
  viewDigest: number;
}

export interface ObservationAcknowledgement {
  participantId: string;
  submissionId: string;
}

export interface IngestReceipt {
  status: 'accepted' | 'duplicate';
  participantId: string;
  submissionId: string;
  cursor: number;
  tick: number;
  submittedParticipants: readonly string[];
  awaitingParticipants: readonly string[];
  /** True when the accepted window has already resolved. */
  resolved: boolean;
}

export type CommandReceipt =
  | ({
      effect: 'interaction';
      transitionRevision: number;
    } & Pick<
      ControlTransitionReceipt,
      'status' | 'participantId' | 'cursor' | 'tick'
    > & {
      submissionId: string;
    })
  | ({
      effect: 'intent';
    } & IngestReceipt);

export interface InterestReceipt {
  status: 'accepted' | 'duplicate';
  participantId: string;
  submissionId: string;
  scopeId: string;
  cursor: number;
  tick: number;
}

export interface AdvanceSummary<TView> {
  resolutions: number;
  partial: boolean;
  cursor: number;
  tick: number;
  digest: number;
  deltas: readonly ObservationDelta<TView>[];
  /** Per-seat notices for rejected inputs that did not advance gameplay. */
  rejections: readonly ObservationRejectionNotice[];
  /** Non-fatal integrity warnings observed while preparing this advance. */
  warnings: readonly SessionWarning[];
}

export interface ObservationRejectionNotice {
  /** Destination seat for this notice. */
  seat: string;
  transitionRevision: number;
  tick: number;
  participantId: string;
  submissionId: string;
  code: 'commit_mismatch';
}

export interface SessionWarning {
  code: 'salt_reuse';
  message: string;
  participantId: string;
  commitmentId: number;
}

export interface TimeoutInput {
  timeoutId: string;
  tick: number;
  participantId?: string | null;
  /** `elapsed`, `disconnect`, or a product-defined non-empty reason. */
  reason: string;
  /** Must be `header.timeoutPolicy` for a signed tick-bounded policy. */
  timeoutPolicyRef?: string;
}

export interface SeatSignatureInput {
  participantId: string;
  tick: number;
  clientTime: number;
  prevChainHash: string;
  sig: string;
}

export interface FinalizeOptions {
  perm: number[];
  /**
   * Semantic host controls this session could accept, e.g. `Restart`. They are
   * never permuted, so the artifact checks an action naming one against this
   * roster instead of the `Action N` alphabet.
   */
  systemActions?: readonly string[];
  visibility?: TranscriptVisibility;
  extensions?: JsonObject;
  /** Opt in to projecting advisory session-event times into replay records. */
  includeHostTime?: boolean;
}

export interface FinalizeRunOptions extends FinalizeOptions {
  /** Authoritative run seed used to derive every ordered level seed. */
  seed: number;
  /** Whether a run stops on loss or deliberately plays every pinned level. */
  advancePolicy?: 'win-to-advance' | 'play-all-levels';
}

const preparedTransition: unique symbol = Symbol('gaos.prepared-transition');

type PreparedCompletion = 'open' | 'committed' | 'aborted';

interface ReceiptState {
  canonicalCommand: string;
  tickId: string;
  receipt: CommandReceipt;
  cursor: number;
}

interface LiveCommitment {
  envelope: CommitmentEnvelope;
  seat: string;
  windowRef: number;
  revealed: boolean;
}

interface InterestScopeState<TView> {
  participantId: string;
  scopeId: string;
  declared: boolean;
  declaration: JsonValue;
  view: TView;
  canonical: string;
  /** Delivery-only adaptive patch state; it has no simulation semantics. */
  patchBackoffRemaining: number;
  patchBackoffWindow: number;
}

interface KernelState<TState, TCommand extends JsonValue, TView> {
  reducerState: TState;
  window: IntentWindow<TCommand>;
  transitionRevision: number;
  cursor: number;
  tick: number;
  lastCheckpointTick: number;
  events: SessionEvent[];
  rejectionHistory: RetainedRejection[];
  receipts: Map<string, ReceiptState>;
  expiredReceiptKeys: Set<string>;
  views: Map<string, TView>;
  /** Canonical form of each cached view, reused by deltas and state digests. */
  viewCanonical: Map<string, string>;
  viewRevisions: Map<string, number>;
  commitments: Map<string, LiveCommitment>;
  nextCommitmentIds: Map<string, number>;
  seenSalts: Map<string, string>;
  interestScopes: Map<string, InterestScopeState<TView>>;
  /** Undefined after a legacy checkpoint whose delivery counters are unknown. */
  observationRevisions: Map<string, number> | undefined;
  controls: Map<string, {
    canonicalControl: string;
    receipt: ControlTransitionReceipt;
  }>;
  hostControls: Map<string, {
    canonicalControl: string;
    receipt: HostControlTransitionReceipt;
  }>;
  intentActions: Map<string, SubmittedAction>;
}

interface PreparedState<TState, TCommand extends JsonValue, TView> {
  owner: object;
  completion: PreparedCompletion;
  next: KernelState<TState, TCommand, TView>;
  drafts: readonly TState[];
  noop: boolean;
}

export interface Prepared<TResult, TView = TickView<unknown, unknown>> {
  readonly baseTransitionRevision: number;
  readonly nextTransitionRevision: number;
  readonly events: readonly SessionEvent[];
  readonly deltas: readonly ObservationDelta<TView>[];
  readonly result: TResult;
  /** Opaque package-owned transition payload. */
  readonly [preparedTransition]: unknown;
}

export type PreparedTransitionErrorCode =
  | 'foreign'
  | 'stale'
  | 'already_completed';

export type SessionConflictErrorCode =
  | 'conflict'
  | 'unknown_submission';

export class PreparedTransitionError extends Error {
  constructor(
    public readonly code: PreparedTransitionErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'PreparedTransitionError';
  }
}

export class SessionConflictError extends Error {
  public readonly code: SessionConflictErrorCode;

  constructor(
    code: SessionConflictErrorCode,
    message: string,
  );
  constructor(message: string);
  constructor(codeOrMessage: SessionConflictErrorCode | string, message?: string) {
    const code = message === undefined ? 'conflict' : codeOrMessage as SessionConflictErrorCode;
    super(message ?? codeOrMessage);
    this.name = 'SessionConflictError';
    this.code = code;
  }
}

export class SessionAdvanceError extends Error {
  constructor(
    public readonly code:
      | 'not_ready'
      | 'stale_target'
      | 'invalid_target'
      | 'invalid_view'
      | 'terminal',
    message: string,
  ) {
    super(message);
    this.name = 'SessionAdvanceError';
  }
}

export interface SessionKernel<
  TCommand extends JsonValue,
  TView,
  TLevel = unknown,
> {
  prepareCommand(submission: CommandSubmission<TCommand>): Prepared<CommandReceipt, TView>;
  prepareIngest(submission: CommandSubmission<TCommand>): Prepared<IngestReceipt, TView>;
  prepareAdvance(target?: number): Prepared<AdvanceSummary<TView>, TView>;
  prepareTimeout(
    timeout: TimeoutInput,
    forcedInput?: SubmittedAction,
  ): Prepared<AdvanceSummary<TView>, TView>;
  prepareExtension(lane: string, record: JsonObject): Prepared<void, TView>;
  prepareControlTransition(
    input: ControlTransitionInput,
  ): Prepared<ControlTransitionReceipt, TView>;
  prepareHostControlTransition(
    input: HostControlTransitionInput,
  ): Prepared<HostControlTransitionReceipt, TView>;
  prepareInterest(submission: InterestSubmission): Prepared<InterestReceipt, TView>;
  prepareSeatSignature(input: SeatSignatureInput): Prepared<void, TView>;
  commit(prepared: Prepared<unknown, TView>): void;
  abort(prepared: Prepared<unknown, TView>): void;
  observe(seat: string, scopeId?: string): TView;
  observeAll(): Readonly<Record<string, TView>>;
  awaitingSeats(): readonly string[];
  cursor(): number;
  tick(): number;
  nextDeadline(): number | undefined;
  viewRevision(seat: string): number;
  snapshot(seat: string): ObservationDelta<TView>;
  snapshot(seat: string, afterTransitionRevision: undefined, scopeId?: string):
    ObservationDelta<TView>;
  snapshot(
    seat: string,
    afterTransitionRevision: number,
    scopeId?: string,
  ): SnapshotResult<TView>;
  checkpoint(): KernelCheckpoint<TLevel, TCommand>;
  compact(
    checkpoint: KernelCheckpoint<TLevel, TCommand>,
    confirmation: CompactionConfirmation,
  ): void;
  retentionFloor(): number;
  sessionHeader(): SessionHeader<TLevel>;
  liveTranscript(): SessionTranscript<TLevel>;
  digest(): number;
}

const DEFAULT_LIMITS = Object.freeze({
  maxCatchUpTicks: 600,
  receiptRetention: 64,
  maxExtensionBytes: 65_536,
  checkpointInterval: 1,
  maxCheckpointObjects: 100_000,
  maxOpenCommitmentsPerSeat: 64,
});
const utf8Encoder = new TextEncoder();

function cloneMapValues<T>(source: Map<string, T>): Map<string, T> {
  return new Map([...source].map(([key, value]) => [key, structuredClone(value)]));
}

function forkInterestScopes<TView>(
  source: Map<string, InterestScopeState<TView>>,
): Map<string, InterestScopeState<TView>> {
  return new Map([...source].map(([key, scope]) => [key, {
    ...scope,
    declaration: structuredClone(scope.declaration),
    // Views are derived immutable values. Drafts replace this reference rather
    // than mutating it, so sharing avoids a full graph clone per prepare call.
    view: scope.view,
  }]));
}

function actionCopy(action: SubmittedAction): SubmittedAction {
  return structuredClone(action);
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isReplayTickTimeoutPolicy(value: unknown): value is ReplayTickTimeoutPolicy {
  return isObjectRecord(value)
    && value.mode === 'ticks'
    && Number.isSafeInteger(value.windowTicks)
    && (value.windowTicks as number) > 0
    && Object.keys(value).every((key) => key === 'mode' || key === 'windowTicks');
}

function deepFreeze<T>(
  value: T,
  maximumObjects = 100_000,
  label = 'prepared value',
): T {
  if (value === null || typeof value !== 'object') return value;
  const pending: object[] = [value];
  const visited = new WeakSet<object>();
  let visitedObjects = 0;
  while (pending.length > 0) {
    const current = pending.pop()!;
    if (visited.has(current)) continue;
    visited.add(current);
    visitedObjects++;
    if (visitedObjects > maximumObjects) {
      throw new RangeError(`${label} exceeds the deep-freeze object limit`);
    }
    for (const child of Object.values(current)) {
      if (child !== null && typeof child === 'object') pending.push(child);
    }
    Object.freeze(current);
  }
  return value;
}

function participantsForView<TView extends SessionView>(
  view: TView,
  fallback: readonly string[],
): string[] {
  if (view.participation?.mode === 'sequential') {
    return [view.participation.activeSeat];
  }
  if (view.participation?.mode === 'simultaneous') {
    return [...view.participation.seats];
  }
  if (view.activeSeat) return [view.activeSeat];
  return [...fallback];
}

function receiptKey(participantId: string, submissionId: string): string {
  return `${participantId}\u0000${submissionId}`;
}

function hostControlKey(actorId: string, controlId: string): string {
  return canonicalJson([actorId, controlId]);
}

function interestScopeKey(participantId: string, scopeId: string): string {
  return `${participantId}\u0000${scopeId}`;
}

function commitmentKey(seat: string, commitmentId: number): string {
  return `${seat}\u0000${commitmentId}`;
}

function eventId(sessionId: string, transitionRevision: number, index: number): string {
  return `${sessionId}:${transitionRevision}:${index}`;
}

function viewDigest(view: unknown): number {
  return fnv1a(canonicalSessionView(view));
}

/** Reconstruct and digest-check one v2 observation envelope. */
export function applyObservationDelta<TView>(
  previous: TView | undefined,
  delta: ObservationDelta<TView>,
): TView {
  let next: TView;
  if (delta.body.kind === 'snapshot') {
    next = structuredClone(delta.body.view);
  } else if (delta.body.kind === 'unchanged') {
    if (previous === undefined) throw new TypeError('unchanged delta requires a prior view');
    next = structuredClone(previous);
  } else {
    if (previous === undefined) throw new TypeError('patch delta requires a prior view');
    next = applyJsonPatch(
      previous as unknown as JsonValue,
      delta.body.operations,
    ) as unknown as TView;
  }
  if (viewDigest(next) !== delta.viewDigest) {
    throw new SessionAdvanceError('invalid_view', 'observation delta digest mismatch');
  }
  return next;
}

export interface PredictionSubmission<TCommand extends JsonValue> {
  participantId: string;
  submissionId: string;
  command: TCommand;
}

export interface MutablePredictionAdapter<TCommand extends JsonValue, TView, TSnapshot> {
  /** Include queues and all state affected by local prediction. */
  capture(): TSnapshot;
  restore(snapshot: TSnapshot): void;
  applyAuthoritative(view: TView): void;
  applyPending(submission: PredictionSubmission<TCommand>): void;
  view(): TView;
  /** Snapshot cleanup must not throw. */
  release?(snapshot: TSnapshot): void;
}

export interface PredictionSessionOptions<TCommand extends JsonValue, TView> {
  initial?: {
    view: TView;
    transitionRevision: number;
    viewRevision: number;
    observationRevision?: number;
  };
  applyPending(view: TView, submission: PredictionSubmission<TCommand>): TView;
  mutable?: never;
}

export interface MutablePredictionSessionOptions<TCommand extends JsonValue, TView, TSnapshot> {
  initial?: PredictionSessionOptions<TCommand, TView>['initial'];
  mutable: MutablePredictionAdapter<TCommand, TView, TSnapshot>;
  applyPending?: never;
}

export type PredictionReconcileResult<TView> =
  | {
    status: 'applied';
    view: TView;
    transitionRevision: number;
    viewRevision: number;
    settled: readonly string[];
    reapplied: readonly string[];
    rolledBack: boolean;
  }
  | {
    status: 'ignored';
    view: TView;
    transitionRevision: number;
    viewRevision: number;
  }
  | {
    status: 'resync_required';
    reason: 'missing_base' | 'transition_gap' | 'observation_gap' | 'view_gap' | 'invalid_delta';
    expectedTransitionRevision?: number;
    expectedObservationRevision?: number;
    receivedTransitionRevision: number;
  };

/**
 * Optimistic reconciliation over authoritative observations. Pending commands
 * replay in local enqueue order. Mutable adapters restore a prediction-free
 * runtime before each correction, including unchanged rejection envelopes.
 */
export class PredictionSession<TCommand extends JsonValue, TView, TSnapshot = unknown> {
  private authoritative: TView | undefined;
  private predicted: TView | undefined;
  private transitionRevision: number | undefined;
  private authoritativeViewRevision: number | undefined;
  private observationRevision: number | undefined;
  private observationScope: string | undefined;
  private runtimeBase: { snapshot: TSnapshot } | undefined;
  private readonly pendingSubmissions: PredictionSubmission<TCommand>[] = [];

  constructor(private readonly options:
    | PredictionSessionOptions<TCommand, TView>
    | MutablePredictionSessionOptions<TCommand, TView, TSnapshot>) {
    if (!isObjectRecord(options as unknown)
      || (typeof options.applyPending === 'function') === (options.mutable !== undefined)) {
      throw new TypeError('PredictionSession requires exactly one of applyPending or mutable');
    }
    if (options.initial !== undefined) {
      if (!Number.isSafeInteger(options.initial.transitionRevision)
        || options.initial.transitionRevision < 0
        || !Number.isSafeInteger(options.initial.viewRevision)
        || options.initial.viewRevision < 0
        || (options.initial.observationRevision !== undefined
          && (!Number.isSafeInteger(options.initial.observationRevision)
            || options.initial.observationRevision < 0))) {
        throw new RangeError('PredictionSession initial revisions must be non-negative integers');
      }
      this.authoritative = structuredClone(options.initial.view);
      this.predicted = structuredClone(options.initial.view);
      this.transitionRevision = options.initial.transitionRevision;
      this.authoritativeViewRevision = options.initial.viewRevision;
      this.observationRevision = options.initial.observationRevision;
      options.mutable?.applyAuthoritative(structuredClone(options.initial.view));
    }
    if (options.mutable) this.runtimeBase = { snapshot: options.mutable.capture() };
  }

  private submissionCopy(submission: PredictionSubmission<TCommand>): PredictionSubmission<TCommand> {
    if (!isObjectRecord(submission)
      || typeof submission.participantId !== 'string' || !submission.participantId
      || typeof submission.submissionId !== 'string' || !submission.submissionId) {
      throw new TypeError('predicted submission must include participantId and submissionId');
    }
    assertJsonValue(submission.command, 'predicted command');
    return structuredClone(submission);
  }

  private duplicate(submission: PredictionSubmission<TCommand>): boolean {
    const key = receiptKey(submission.participantId, submission.submissionId);
    const previous = this.pendingSubmissions.find((entry) => (
      receiptKey(entry.participantId, entry.submissionId) === key
    ));
    if (!previous) return false;
    if (canonicalJson(previous.command) !== canonicalJson(submission.command)) {
      throw new SessionConflictError('predicted submission id was reused with different content');
    }
    return true;
  }

  /** Remember an input already applied by the product; does not apply it again. */
  track(submission: PredictionSubmission<TCommand>): void {
    const detached = this.submissionCopy(submission);
    if (!this.duplicate(detached)) this.pendingSubmissions.push(detached);
  }

  predict(submission: PredictionSubmission<TCommand>): TView {
    if (this.predicted === undefined) {
      throw new SessionAdvanceError('invalid_view', 'prediction requires an authoritative snapshot');
    }
    const detached = this.submissionCopy(submission);
    if (this.duplicate(detached)) return this.view()!;
    const runtime = this.options.mutable;
    let next: TView;
    if (runtime) {
      const previous = runtime.capture();
      try {
        runtime.applyPending(structuredClone(detached));
        next = structuredClone(runtime.view());
      } catch (error) {
        runtime.restore(previous);
        throw error;
      } finally {
        runtime.release?.(previous);
      }
    } else {
      next = structuredClone(this.options.applyPending!(
        structuredClone(this.predicted), structuredClone(detached),
      ));
    }
    this.pendingSubmissions.push(detached);
    this.predicted = next;
    return structuredClone(next);
  }

  reconcile(delta: ObservationDelta<TView>): PredictionReconcileResult<TView> {
    return this.apply(delta, false);
  }

  /** Replace the observation chain and drop every pending prediction atomically. */
  reset(delta: ObservationDelta<TView>): PredictionReconcileResult<TView> {
    if (delta.body.kind !== 'snapshot') {
      return { status: 'resync_required', reason: 'missing_base', receivedTransitionRevision: delta.transitionRevision };
    }
    return this.apply(delta, true);
  }

  private apply(delta: ObservationDelta<TView>, reset: boolean): PredictionReconcileResult<TView> {
    const origin = delta.origin ?? 'resolution';
    const scope = interestScopeKey(delta.seat, delta.scopeId ?? delta.seat);
    const repair = origin === 'snapshot' && delta.body.kind === 'snapshot';
    const adoptingSnapshot = repair && this.observationRevision === undefined
      && delta.observationRevision !== undefined;
    if (!Number.isSafeInteger(delta.transitionRevision) || delta.transitionRevision < 0
      || !Number.isSafeInteger(delta.viewRevision) || delta.viewRevision < 0
      || (delta.observationRevision !== undefined
        && (!Number.isSafeInteger(delta.observationRevision) || delta.observationRevision < 0))
      || (origin === 'snapshot' && !repair)
      || (!reset && this.observationScope !== undefined && this.observationScope !== scope)) {
      return { status: 'resync_required', reason: 'invalid_delta', receivedTransitionRevision: delta.transitionRevision };
    }
    if (!reset && this.transitionRevision !== undefined
      && (delta.transitionRevision < this.transitionRevision
        || (!adoptingSnapshot && delta.transitionRevision === this.transitionRevision
          && (delta.observationRevision === undefined || this.observationRevision === undefined
            || delta.observationRevision <= this.observationRevision)))) {
      return {
        status: 'ignored', view: this.view()!,
        transitionRevision: this.transitionRevision,
        viewRevision: this.authoritativeViewRevision!,
      };
    }
    if (!reset && this.observationRevision !== undefined && delta.observationRevision === undefined) {
      return {
        status: 'resync_required', reason: 'observation_gap',
        expectedObservationRevision: this.observationRevision + 1,
        receivedTransitionRevision: delta.transitionRevision,
      };
    }
    if (!reset && !repair && delta.observationRevision !== undefined) {
      if (this.observationRevision === undefined) {
        return { status: 'resync_required', reason: 'missing_base', receivedTransitionRevision: delta.transitionRevision };
      }
      if (delta.observationRevision !== this.observationRevision + 1) {
        return {
          status: 'resync_required', reason: 'observation_gap',
          expectedObservationRevision: this.observationRevision + 1,
          receivedTransitionRevision: delta.transitionRevision,
        };
      }
    }
    if (!reset && !repair && delta.observationRevision === undefined
      && this.transitionRevision !== undefined
      && delta.transitionRevision !== this.transitionRevision + 1) {
      return {
        status: 'resync_required', reason: 'transition_gap',
        expectedTransitionRevision: this.transitionRevision + 1,
        receivedTransitionRevision: delta.transitionRevision,
      };
    }
    if (!reset && this.authoritativeViewRevision !== undefined
      && origin !== 'snapshot' && origin !== 'interest'
      && (delta.viewRevision < this.authoritativeViewRevision
        || delta.viewRevision > this.authoritativeViewRevision + 1
        || (delta.body.kind === 'patch' && delta.viewRevision !== this.authoritativeViewRevision + 1))) {
      return { status: 'resync_required', reason: 'view_gap', receivedTransitionRevision: delta.transitionRevision };
    }
    if (this.authoritative === undefined && delta.body.kind !== 'snapshot') {
      return { status: 'resync_required', reason: 'missing_base', receivedTransitionRevision: delta.transitionRevision };
    }
    let nextAuthoritative: TView;
    try {
      nextAuthoritative = applyObservationDelta(reset ? undefined : this.authoritative, delta);
    } catch {
      return { status: 'resync_required', reason: 'invalid_delta', receivedTransitionRevision: delta.transitionRevision };
    }
    const settledKeys = new Set([
      ...delta.acknowledgements, ...delta.rejections,
    ].map(({ participantId, submissionId }) => receiptKey(participantId, submissionId)));
    const settled: string[] = [];
    const remaining = this.pendingSubmissions.filter((submission) => {
      const wasSettled = reset || settledKeys.has(receiptKey(submission.participantId, submission.submissionId));
      if (wasSettled) settled.push(submission.submissionId);
      return !wasSettled;
    });
    let nextPredicted: TView;
    const runtime = this.options.mutable;
    if (runtime) {
      const previous = runtime.capture();
      let nextBase: { snapshot: TSnapshot } | undefined;
      try {
        if (this.runtimeBase) runtime.restore(this.runtimeBase.snapshot);
        runtime.applyAuthoritative(structuredClone(nextAuthoritative));
        nextBase = { snapshot: runtime.capture() };
        for (const submission of remaining) runtime.applyPending(structuredClone(submission));
        nextPredicted = structuredClone(runtime.view());
      } catch (error) {
        runtime.restore(previous);
        if (nextBase) runtime.release?.(nextBase.snapshot);
        throw error;
      } finally {
        runtime.release?.(previous);
      }
      if (this.runtimeBase) runtime.release?.(this.runtimeBase.snapshot);
      this.runtimeBase = nextBase;
    } else {
      nextPredicted = structuredClone(nextAuthoritative);
      for (const submission of remaining) {
        nextPredicted = structuredClone(this.options.applyPending!(
          structuredClone(nextPredicted), structuredClone(submission),
        ));
      }
    }
    this.pendingSubmissions.splice(0, this.pendingSubmissions.length, ...remaining);
    this.authoritative = nextAuthoritative;
    this.predicted = nextPredicted;
    this.transitionRevision = delta.transitionRevision;
    this.authoritativeViewRevision = delta.viewRevision;
    this.observationRevision = delta.observationRevision;
    this.observationScope = scope;
    return {
      status: 'applied', view: structuredClone(nextPredicted),
      transitionRevision: delta.transitionRevision, viewRevision: delta.viewRevision,
      settled, reapplied: remaining.map(({ submissionId }) => submissionId),
      rolledBack: settled.length > 0 || remaining.length > 0,
    };
  }

  get transitionWatermark(): number { return this.transitionRevision ?? -1; }

  pending(): readonly PredictionSubmission<TCommand>[] {
    return deepFreeze(structuredClone(this.pendingSubmissions));
  }

  view(): TView | undefined {
    if (this.predicted === undefined) return undefined;
    return structuredClone(this.options.mutable?.view() ?? this.predicted);
  }

  /** Restore the authoritative runtime and release snapshots when detaching. */
  dispose(): void {
    if (this.runtimeBase) {
      this.options.mutable?.restore(this.runtimeBase.snapshot);
      this.options.mutable?.release?.(this.runtimeBase.snapshot);
    }
    this.runtimeBase = undefined;
    this.authoritative = undefined;
    this.predicted = undefined;
    this.transitionRevision = undefined;
    this.authoritativeViewRevision = undefined;
    this.observationRevision = undefined;
    this.observationScope = undefined;
    this.pendingSubmissions.length = 0;
  }
}

function canonicalSessionView(view: unknown): string {
  try {
    return canonicalJson(view);
  } catch (error) {
    throw new SessionAdvanceError(
      'invalid_view',
      `reducer view must be canonically encodable (${error instanceof Error
        ? error.message
        : String(error)})`,
    );
  }
}

function compareUnicodeCodePoints(left: string, right: string): number {
  const leftPoints = Array.from(left, (value) => value.codePointAt(0)!);
  const rightPoints = Array.from(right, (value) => value.codePointAt(0)!);
  const length = Math.min(leftPoints.length, rightPoints.length);
  for (let index = 0; index < length; index++) {
    const difference = leftPoints[index]! - rightPoints[index]!;
    if (difference !== 0) return difference;
  }
  return leftPoints.length - rightPoints.length;
}

function checkpointIntegrityDigest(
  checkpoint: Omit<KernelCheckpoint, 'integrityDigest'>,
): string {
  const bytes = sha256(utf8Encoder.encode(canonicalJson(
    checkpoint as unknown as JsonValue,
  )));
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function sortedEntries<T>(value: ReadonlyMap<string, T>): Array<[string, T]> {
  return [...value].sort(([left], [right]) => compareUnicodeCodePoints(left, right));
}

/** Derive the durable session header without initializing reducer state. */
export function sessionHeaderFor<
  TLevel,
  TState,
  TCommand extends JsonValue,
  TView extends SessionView,
>(
  options: SessionKernelOptions<TLevel, TState, TCommand, TView>,
): SessionHeader<TLevel> {
  return {
    sessionId: options.sessionId,
    ...(options.applyHostControlTransition === undefined ? {} : { hostControl: 'gaos.host-control.v1' as const }),
    game: structuredClone(options.game),
    levelId: options.levelId,
    ...(options.levelVersion === undefined ? {} : { levelVersion: options.levelVersion }),
    level: structuredClone(options.level),
    seed: options.seed,
    seedPolicy: options.seedPolicy,
    seats: [...options.seats],
    cadence: options.cadence.mode === 'turns'
      ? { mode: 'turns' }
      : { mode: 'ticks', ticksPerSecond: options.cadence.rate.ticksPerSecond },
    ...(options.timeoutPolicy === undefined
      ? {}
      : { timeoutPolicy: structuredClone(options.timeoutPolicy) }),
    ...(options.seatKeys === undefined
      ? {}
      : { seatKeys: structuredClone(options.seatKeys) }),
    ...(options.signaturePolicy === undefined
      ? {}
      : { signaturePolicy: structuredClone(options.signaturePolicy) }),
    ...(options.dmath === undefined
      ? {}
      : {
        dmath: {
          algorithm: options.dmath.algorithm,
          backend: options.dmath.backend,
        },
      }),
  };
}

class SessionKernelImpl<
  TLevel,
  TState,
  TCommand extends JsonValue,
  TView extends SessionView,
> implements SessionKernel<TCommand, TView, TLevel> {
  private readonly owner = {};
  private readonly isolation: SessionStateIsolation<TState>;
  private readonly limits: Required<SessionLimits>;
  private readonly checkpointCodec: SessionCheckpointCodec<TState>;
  private readonly historyLookup: SessionHistoryLookup | undefined;
  private readonly header: SessionHeader<TLevel>;
  private readonly tickTimeoutPolicy: ReplayTickTimeoutPolicy | undefined;
  private readonly observationCodec: Required<ObservationCodecV2Options>;
  /** O(1) permanent idempotency index, rebuilt from durable accepted events. */
  private readonly historicalSubmissionKeys = new Set<string>();
  private readonly historicalInterestCommands = new Map<string, string>();
  private readonly draftForks = new WeakMap<
    KernelState<TState, TCommand, TView>,
    TState
  >();
  private live!: KernelState<TState, TCommand, TView>;
  private compactedRetentionFloor = 0;

  constructor(
    private readonly options: SessionKernelOptions<TLevel, TState, TCommand, TView>,
    transcript?: SessionTranscript<TLevel>,
    checkpoint?: KernelCheckpoint<TLevel, TCommand>,
  ) {
    if (!isObjectRecord(options)) {
      throw new TypeError('session kernel options must be an object');
    }
    if (!Number.isSafeInteger(options.seed) || options.seed < 0 || options.seed > 0xffff_ffff) {
      throw new RangeError('seed must be an unsigned 32-bit integer');
    }
    if (new Set(options.seats).size !== options.seats.length || options.seats.length === 0) {
      throw new TypeError('seats must be non-empty and unique');
    }
    if (options.cadence.mode === 'ticks' && !('advance' in options.reducer)) {
      throw new TypeError('ticks cadence requires TickReducer.advance');
    }
    if (options.hostTime !== 'none' && typeof options.hostTime !== 'function') {
      throw new TypeError("hostTime must be a UTC epoch-millisecond provider or 'none'");
    }
    if (options.applyControlTransition !== undefined
      && typeof options.applyControlTransition !== 'function') {
      throw new TypeError('applyControlTransition must be a function');
    }
    if (options.applyHostControlTransition !== undefined
      && typeof options.applyHostControlTransition !== 'function') {
      throw new TypeError('applyHostControlTransition must be a function');
    }
    const hasLegacyAdapter = typeof options.commandToAction === 'function';
    const hasClassifier = typeof options.classifyCommand === 'function';
    if (hasLegacyAdapter === hasClassifier) {
      throw new TypeError('session must configure exactly one command adapter');
    }
    this.tickTimeoutPolicy = undefined;
    if (options.timeoutPolicy !== undefined) {
      if (!isObjectRecord(options.timeoutPolicy)) {
        throw new TypeError('timeoutPolicy must be an object');
      }
      canonicalJson(options.timeoutPolicy);
      const tickPolicy = isReplayTickTimeoutPolicy(options.timeoutPolicy);
      if (options.seatKeys !== undefined && !tickPolicy) {
        throw new TypeError(
          'signed timeoutPolicy must be { mode: "ticks", windowTicks: positiveInteger }',
        );
      }
      if (tickPolicy) {
        this.tickTimeoutPolicy = structuredClone(
          options.timeoutPolicy,
        ) as unknown as ReplayTickTimeoutPolicy;
        if (options.cadence.mode !== 'ticks') {
          throw new TypeError('tick-bounded timeoutPolicy requires ticks cadence');
        }
        if (typeof options.timeoutToAction !== 'function') {
          throw new TypeError('tick-bounded timeoutPolicy requires timeoutToAction');
        }
      }
    }
    if (options.timeoutToAction !== undefined && typeof options.timeoutToAction !== 'function') {
      throw new TypeError('timeoutToAction must be a function');
    }
    if (options.interest !== undefined) {
      if (!isObjectRecord(options.interest)
        || typeof options.interest.narrowView !== 'function') {
        throw new TypeError('interest must supply narrowView');
      }
      const maximum = options.interest.maxScopesPerSeat ?? 8;
      if (!Number.isSafeInteger(maximum) || maximum <= 0) {
        throw new RangeError('interest.maxScopesPerSeat must be a positive safe integer');
      }
      if (options.seatKeys === undefined) {
        throw new TypeError('interest declarations require the RFC-010 signing roster');
      }
    }
    if ((options.seatKeys === undefined) !== (options.signaturePolicy === undefined)) {
      throw new TypeError('seatKeys and signaturePolicy must be supplied together');
    }
    if (options.seatKeys !== undefined) {
      submissionRosterHashV1(options.seatKeys);
      if (options.signaturePolicy?.scheme !== SUBMISSION_SIGNATURE_SCHEME) {
        throw new TypeError(`signaturePolicy.scheme must be ${SUBMISSION_SIGNATURE_SCHEME}`);
      }
      const rosterSeats = new Set(options.seatKeys.map(({ id }) => id));
      if (rosterSeats.size !== options.seats.length
        || options.seats.some((seat) => !rosterSeats.has(seat))) {
        throw new TypeError('seatKeys must name every declared session seat exactly once');
      }
    }
    this.limits = {
      maxFutureTicks: options.limits?.maxFutureTicks
        ?? (options.cadence.mode === 'ticks'
          ? options.cadence.rate.ticksPerSecond * 2
          : 1),
      maxCatchUpTicks: options.limits?.maxCatchUpTicks ?? DEFAULT_LIMITS.maxCatchUpTicks,
      receiptRetention: options.limits?.receiptRetention ?? DEFAULT_LIMITS.receiptRetention,
      maxExtensionBytes: options.limits?.maxExtensionBytes ?? DEFAULT_LIMITS.maxExtensionBytes,
      checkpointInterval: options.limits?.checkpointInterval ?? DEFAULT_LIMITS.checkpointInterval,
      maxCheckpointObjects: options.limits?.maxCheckpointObjects
        ?? DEFAULT_LIMITS.maxCheckpointObjects,
      maxOpenCommitmentsPerSeat: options.limits?.maxOpenCommitmentsPerSeat
        ?? DEFAULT_LIMITS.maxOpenCommitmentsPerSeat,
    };
    for (const [key, value] of Object.entries(this.limits)) {
      if (!Number.isSafeInteger(value) || value < (key === 'receiptRetention' ? 0 : 1)) {
        throw new RangeError(`${key} has an invalid bound`);
      }
    }
    const observationCodec = options.observationCodec ?? { version: 'v2' };
    if (!isObjectRecord(observationCodec) || observationCodec.version !== 'v2') {
      throw new TypeError('observationCodec must be a v2 options object');
    }
    const patchStrategy = observationCodec.patchStrategy ?? 'adaptive';
    const patchBackoffTicks = observationCodec.patchBackoffTicks ?? 8;
    const maxPatchBackoffTicks = observationCodec.maxPatchBackoffTicks
      ?? Math.max(32, patchBackoffTicks);
    const maxOperations = observationCodec.maxOperations ?? 2_048;
    const maxBytes = observationCodec.maxBytes ?? 65_536;
    const minReduction = observationCodec.minReduction ?? 4;
    if (patchStrategy !== 'adaptive' && patchStrategy !== 'never') {
      throw new TypeError("patchStrategy must be 'adaptive' or 'never'");
    }
    if (!Number.isSafeInteger(patchBackoffTicks) || patchBackoffTicks < 0) {
      throw new RangeError('patchBackoffTicks must be a non-negative safe integer');
    }
    if (!Number.isSafeInteger(maxPatchBackoffTicks)
      || maxPatchBackoffTicks < patchBackoffTicks) {
      throw new RangeError(
        'maxPatchBackoffTicks must be a safe integer >= patchBackoffTicks',
      );
    }
    if (!Number.isSafeInteger(maxOperations) || maxOperations <= 0
      || !Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
      throw new RangeError('v2 observation codec bounds must be positive safe integers');
    }
    if (!Number.isFinite(minReduction) || minReduction < 1) {
      throw new RangeError('minReduction must be a finite number >= 1');
    }
    this.observationCodec = {
      version: 'v2',
      patchStrategy,
      patchBackoffTicks,
      maxPatchBackoffTicks,
      maxOperations,
      maxBytes,
      minReduction,
    };
    this.isolation = options.stateIsolation ?? {
      fork: (state: TState): TState => structuredClone(state),
    };
    this.checkpointCodec = options.checkpointCodec ?? {
      id: 'gaos.json',
      version: '1',
      encode: (state: TState): JsonValue => {
        const encoded = structuredClone(state) as unknown;
        assertJsonValue(encoded, 'checkpoint reducerState');
        return encoded;
      },
      decode: (value: JsonValue): TState => structuredClone(value) as TState,
    };
    if (typeof this.checkpointCodec.id !== 'string' || !this.checkpointCodec.id
      || typeof this.checkpointCodec.version !== 'string' || !this.checkpointCodec.version
      || typeof this.checkpointCodec.encode !== 'function'
      || typeof this.checkpointCodec.decode !== 'function') {
      throw new TypeError('checkpointCodec must provide id, version, encode, and decode');
    }
    this.historyLookup = options.historyLookup;
    if (this.historyLookup !== undefined
      && (typeof this.historyLookup.gameplaySubmission !== 'function'
        || typeof this.historyLookup.interestCommand !== 'function'
        || typeof this.historyLookup.saltIdentity !== 'function')) {
      throw new TypeError('historyLookup must provide gameplay, interest, and salt lookups');
    }
    this.header = sessionHeaderFor(options);
    // Loading old history must not silently grant a new control capability.
    const recoveredHeader = checkpoint?.header ?? transcript?.header;
    if (recoveredHeader !== undefined && recoveredHeader.hostControl === undefined) {
      delete this.header.hostControl;
    }
    if (checkpoint !== undefined) {
      this.restoreCheckpoint(checkpoint);
      if (transcript !== undefined) this.rehydrate(transcript);
      return;
    }
    const levelSeed = options.seedPolicy === 'gaos.run-level-seed.v1'
      ? runLevelSeed(options.seed, 0)
      : options.seed;
    const initialState = options.reducer.init(options.level, levelSeed);
    try {
      const probe = this.isolation.fork(initialState);
      this.isolation.discard?.(probe);
    } catch (error) {
      throw new TypeError(
        'reducer state is not cloneable; provide SessionStateIsolation.fork'
        + ` (${error instanceof Error ? error.message : String(error)})`,
      );
    }
    const initialView = options.reducer.view(initialState);
    try {
      replayMetricsFor(options.reducer, initialState, initialView);
    } catch (error) {
      throw new TypeError(
        `reducer replay metrics are invalid (${error instanceof Error
          ? error.message
          : String(error)})`,
      );
    }
    const participants = this.validatedParticipantsForView(initialView);
    const views = new Map<string, TView>();
    const viewCanonical = new Map<string, string>();
    const revisions = new Map<string, number>();
    const interestScopes = new Map<string, InterestScopeState<TView>>();
    for (const seat of options.seats) {
      const seatView = this.viewFor(initialState, seat);
      views.set(seat, seatView);
      let canonical: string;
      try {
        canonical = canonicalSessionView(seatView);
        viewCanonical.set(seat, canonical);
      } catch (error) {
        throw new TypeError(
          error instanceof Error ? error.message : 'reducer view must be canonically encodable',
        );
      }
      revisions.set(seat, 0);
      interestScopes.set(interestScopeKey(seat, seat), {
        participantId: seat,
        scopeId: seat,
        declared: false,
        declaration: null,
        view: seatView,
        canonical,
        patchBackoffRemaining: 0,
        patchBackoffWindow: patchBackoffTicks,
      });
    }
    this.live = {
      reducerState: initialState,
      window: createIntentWindow(options.sessionId, 0, participants),
      transitionRevision: 0,
      cursor: 0,
      tick: 0,
      lastCheckpointTick: 0,
      events: [],
      rejectionHistory: [],
      receipts: new Map(),
      expiredReceiptKeys: new Set(),
      views,
      viewCanonical,
      viewRevisions: revisions,
      commitments: new Map(),
      nextCommitmentIds: new Map(),
      seenSalts: new Map(),
      interestScopes,
      observationRevisions: new Map(),
      controls: new Map(),
      hostControls: new Map(),
      intentActions: new Map(),
    };
    if (transcript !== undefined) this.rehydrate(transcript);
  }

  private sessionView(state: TState): SessionView {
    return this.options.reducer.sessionView?.(state)
      ?? this.options.reducer.view(state);
  }

  private viewFor(state: TState, seat: string): TView {
    if (!this.options.seats.includes(seat)) throw new RangeError(`unknown seat ${seat}`);
    return this.options.reducer.viewFor
      ? this.options.reducer.viewFor(state, seat)
      : this.options.reducer.view(state);
  }

  private replayMetrics(state: TState, view: SessionView): ReplayMetrics {
    try {
      return replayMetricsFor(
        this.options.reducer,
        state,
        view as TView,
      );
    } catch (error) {
      throw new SessionAdvanceError(
        'invalid_view',
        `reducer replay metrics are invalid (${error instanceof Error
          ? error.message
          : String(error)})`,
      );
    }
  }

  private encodedObservation(
    previous: TView,
    next: TView,
    nextCanonical: string,
    unchanged: boolean,
    patchBackoffRemaining: number,
    patchBackoffWindow: number,
  ): Pick<ObservationDelta<TView>, 'codec' | 'body'> & {
    patchBackoffRemaining: number;
    patchBackoffWindow: number;
  } {
    if (unchanged) {
      return {
        codec: 'v2',
        body: { kind: 'unchanged' },
        patchBackoffRemaining,
        patchBackoffWindow,
      };
    }
    if (this.observationCodec.patchStrategy === 'never') {
      return {
        codec: 'v2',
        body: { kind: 'snapshot', view: structuredClone(next) },
        patchBackoffRemaining: 0,
        patchBackoffWindow: this.observationCodec.patchBackoffTicks,
      };
    }
    if (patchBackoffRemaining > 0) {
      return {
        codec: 'v2',
        body: { kind: 'snapshot', view: structuredClone(next) },
        patchBackoffRemaining: patchBackoffRemaining - 1,
        patchBackoffWindow,
      };
    }
    const snapshotBytes = utf8Encoder.encode(nextCanonical).length;
    const maximumPatchBytes = Math.min(
      this.observationCodec.maxBytes,
      Math.floor(snapshotBytes / this.observationCodec.minReduction),
    );
    try {
      const patch = maximumPatchBytes < 2
        ? null
        : createBoundedValidatedJsonPatch(
            previous as unknown as JsonValue,
            next as unknown as JsonValue,
            this.observationCodec.maxOperations,
            maximumPatchBytes,
          );
      if (patch !== null) {
        return {
          codec: 'v2',
          body: { kind: 'patch', operations: patch.operations },
          patchBackoffRemaining: 0,
          patchBackoffWindow: this.observationCodec.patchBackoffTicks,
        };
      }
    } catch {
      // Unsafe pointer keys use the mandatory snapshot fallback.
    }
    return {
      codec: 'v2',
      body: { kind: 'snapshot', view: structuredClone(next) },
      patchBackoffRemaining: patchBackoffWindow,
      patchBackoffWindow: Math.min(
        this.observationCodec.maxPatchBackoffTicks,
        Math.max(
          this.observationCodec.patchBackoffTicks,
          patchBackoffWindow * 2,
        ),
      ),
    };
  }

  private scopedView(
    fullView: TView,
    scope: Pick<InterestScopeState<TView>, 'participantId' | 'scopeId' | 'declaration'>,
    cursor: number,
    tick: number,
  ): { view: TView; canonical: string } {
    const interest = this.options.interest;
    const usesFullView = ('declared' in scope && !scope.declared)
      || interest === undefined;
    const view = usesFullView
      ? fullView
      : interest.narrowView(structuredClone(fullView), {
        sessionId: this.options.sessionId,
        participantId: scope.participantId,
        scopeId: scope.scopeId,
        cursor,
        tick,
        declaration: structuredClone(scope.declaration),
      });
    const canonical = canonicalSessionView(view);
    if (!isJsonProjection(
      fullView as unknown as JsonValue,
      view as unknown as JsonValue,
    )) {
      throw new SessionAdvanceError(
        'invalid_view',
        `interest scope ${scope.scopeId} widened or altered the partitioned view`,
      );
    }
    // A product hook may retain the object it returns. Detach declared scopes
    // from that reference; default scopes can safely share the internal view.
    return { view: usesFullView ? view : structuredClone(view), canonical };
  }

  private validatedParticipantsForView(view: SessionView): string[] {
    if (view.status === 'ended' && view.stars !== undefined) {
      throw new SessionAdvanceError(
        'invalid_view',
        'an ended session view must not report stars',
      );
    }
    const participants = participantsForView(view, this.options.seats);
    if (participants.length === 0
      || participants.some((seat) => !this.options.seats.includes(seat))) {
      const declared = [...this.options.seats].sort(compareUnicodeCodePoints);
      const supplied = [...participants].sort(compareUnicodeCodePoints);
      const reason = supplied.length === 0
        ? 'supplied set is empty'
        : `undeclared seats: ${supplied
          .filter((seat) => !this.options.seats.includes(seat))
          .join(', ')}`;
      throw new TypeError(
        `reducer participation must name one or more declared session seats; `
        + `declared=[${declared.join(', ')}], supplied=[${supplied.join(', ')}] (${reason})`,
      );
    }
    return participants;
  }

  private forkLive(): KernelState<TState, TCommand, TView> {
    const reducerState = this.isolation.fork(this.live.reducerState);
    const draft: KernelState<TState, TCommand, TView> = {
      reducerState,
      window: structuredClone(this.live.window),
      transitionRevision: this.live.transitionRevision,
      cursor: this.live.cursor,
      tick: this.live.tick,
      lastCheckpointTick: this.live.lastCheckpointTick,
      events: [...this.live.events],
      rejectionHistory: structuredClone(this.live.rejectionHistory),
      receipts: cloneMapValues(this.live.receipts),
      expiredReceiptKeys: new Set(this.live.expiredReceiptKeys),
      // Derived views are immutable and replaced, never mutated in place.
      views: new Map(this.live.views),
      viewCanonical: new Map(this.live.viewCanonical),
      viewRevisions: new Map(this.live.viewRevisions),
      commitments: cloneMapValues(this.live.commitments),
      nextCommitmentIds: new Map(this.live.nextCommitmentIds),
      seenSalts: new Map(this.live.seenSalts),
      interestScopes: forkInterestScopes(this.live.interestScopes),
      observationRevisions: this.live.observationRevisions === undefined
        ? undefined : new Map(this.live.observationRevisions),
      controls: cloneMapValues(this.live.controls),
      hostControls: cloneMapValues(this.live.hostControls),
      intentActions: cloneMapValues(this.live.intentActions),
    };
    this.draftForks.set(draft, reducerState);
    return draft;
  }

  private takeDraftResources(
    draft: KernelState<TState, TCommand, TView>,
  ): readonly TState[] {
    const original = this.draftForks.get(draft);
    this.draftForks.delete(draft);
    if (original === undefined || original === draft.reducerState) {
      return [draft.reducerState];
    }
    return [original, draft.reducerState];
  }

  private discardDraft(draft: KernelState<TState, TCommand, TView>): void {
    for (const resource of this.takeDraftResources(draft)) {
      this.isolation.discard?.(resource);
    }
  }

  private makePrepared<TResult>(
    draft: KernelState<TState, TCommand, TView>,
    rawEvents: RawSessionEvent[],
    deltas: ObservationDelta<TView>[],
    result: TResult,
    noop = false,
  ): Prepared<TResult, TView> {
    const base = this.live.transitionRevision;
    const nextRevision = noop ? base : base + 1;
    const events = rawEvents.map((raw, index): SessionEvent => {
      let hostTime: number | undefined;
      if (this.options.hostTime !== 'none') {
        const providedHostTime = this.options.hostTime();
        if (!Number.isSafeInteger(providedHostTime) || providedHostTime < 0) {
          throw new RangeError('hostTime must be non-negative UTC epoch milliseconds');
        }
        hostTime = providedHostTime;
      }
      return {
        ...structuredClone(raw),
        eventId: eventId(this.options.sessionId, nextRevision, index),
        transitionRevision: nextRevision,
        ...(hostTime === undefined ? {} : { hostTime }),
      } as SessionEvent;
    });
    if (!noop) {
      draft.transitionRevision = nextRevision;
      for (const delta of deltas) {
        const key = interestScopeKey(delta.seat, delta.scopeId ?? delta.seat);
        const revision = this.advanceObservationRevision(draft, key);
        if (revision !== undefined) delta.observationRevision = revision;
      }
      draft.events.push(...events);
      draft.rejectionHistory.push(...events.flatMap((event) => (
        event.kind === 'rejection'
          ? [{
            transitionRevision: event.transitionRevision,
            tick: event.tick,
            participantId: event.participantId,
            submissionId: event.submissionId,
            code: event.code,
          }]
          : []
      )));
    }
    // The two delta array shells intentionally remain distinct, while one
    // structured clone memoizes their shared (and usually much larger)
    // element graph. This preserves the prepared-result isolation contract
    // without serializing every snapshot twice.
    const published = deepFreeze(structuredClone({
      events,
      deltas: [...deltas],
      result,
    }));
    const state: PreparedState<TState, TCommand, TView> = {
      owner: this.owner,
      completion: 'open',
      next: draft,
      drafts: this.takeDraftResources(draft),
      noop,
    };
    return Object.freeze({
      baseTransitionRevision: base,
      nextTransitionRevision: nextRevision,
      events: published.events,
      deltas: published.deltas,
      result: published.result,
      [preparedTransition]: state as PreparedState<unknown, JsonValue, unknown>,
    });
  }

  private advanceObservationRevision(
    state: KernelState<TState, TCommand, TView>,
    scopeKey: string,
  ): number | undefined {
    if (state.observationRevisions === undefined) return undefined;
    const revision = (state.observationRevisions.get(scopeKey) ?? 0) + 1;
    if (!Number.isSafeInteger(revision)) throw new RangeError('observation revision exhausted');
    state.observationRevisions.set(scopeKey, revision);
    return revision;
  }

  private preparedState(
    prepared: Prepared<unknown, TView>,
    allowAborted = false,
  ): PreparedState<TState, TCommand, TView> {
    const value = prepared?.[preparedTransition] as
      | PreparedState<TState, TCommand, TView>
      | undefined;
    if (!value || value.owner !== this.owner) {
      throw new PreparedTransitionError('foreign', 'prepared transition belongs to another kernel');
    }
    if (value.completion !== 'open' && !(allowAborted && value.completion === 'aborted')) {
      throw new PreparedTransitionError(
        'already_completed',
        `prepared transition was already ${value.completion}`,
      );
    }
    return value;
  }

  prepareCommand(
    submission: CommandSubmission<TCommand>,
  ): Prepared<CommandReceipt, TView> {
    if (this.options.classifyCommand === undefined) {
      const prepared = this.prepareIntent(submission);
      return {
        ...prepared,
        result: { ...prepared.result, effect: 'intent' },
      };
    }
    if (submission === null || typeof submission !== 'object' || Array.isArray(submission)) {
      throw new IntentCollectionError('invalid_submission', 'submission must be an object');
    }
    if (submission.protocol !== PROTOCOL_ID || submission.protocolVersion !== PROTOCOL_VERSION) {
      throw new IntentCollectionError(
        'invalid_protocol',
        `expected ${PROTOCOL_ID} ${PROTOCOL_VERSION}`,
      );
    }
    if (submission.sessionId !== this.options.sessionId) {
      throw new IntentCollectionError('wrong_session', 'submission session does not match endpoint');
    }
    let canonicalCommand: string;
    try {
      canonicalCommand = canonicalJson(submission.command);
    } catch (error) {
      throw new IntentCollectionError(
        'invalid_submission',
        error instanceof Error ? error.message : 'submission command must contain plain JSON',
      );
    }
    if (this.header.signaturePolicy !== undefined) {
      const hasClientTime = submission.clientTime !== undefined;
      const hasPrevious = submission.prevChainHash !== undefined;
      if (hasClientTime !== hasPrevious || (submission.sig !== undefined && !hasClientTime)) {
        throw new IntentCollectionError(
          'invalid_submission',
          'signed sessions require both clientTime and prevChainHash, with sig optional',
        );
      }
      if (hasClientTime) {
        if (!Number.isSafeInteger(submission.clientTime) || submission.clientTime! < 0) {
          throw new IntentCollectionError(
            'invalid_submission',
            'clientTime must be a non-negative safe integer',
          );
        }
        try {
          signatureBytesFromBase64(submission.prevChainHash!, 'prevChainHash', 32);
          if (submission.sig !== undefined) {
            signatureBytesFromBase64(submission.sig, 'sig', 64);
          }
        } catch (error) {
          throw new IntentCollectionError(
            'invalid_submission',
            error instanceof Error ? error.message : String(error),
          );
        }
      }
    }
    const key = receiptKey(submission.participantId, submission.submissionId);
    if (this.live.controls.has(key)
      || this.historyLookup?.controlTransition?.(
        submission.participantId,
        submission.submissionId,
      ) !== undefined) {
      throw new SessionConflictError(
        'submission id was previously used by a control transition',
      );
    }
    const existing = this.live.receipts.get(key);
    if (existing !== undefined) {
      if (existing.canonicalCommand !== canonicalCommand
        || existing.tickId !== submission.tickId
        || existing.cursor !== submission.revision) {
        throw new SessionConflictError('submission id was reused with different content or cursor');
      }
      const draft = this.forkLive();
      try {
        return this.makePrepared(draft, [], [], {
          ...existing.receipt,
          status: 'duplicate',
          ...(existing.receipt.effect === 'intent'
            ? { resolved: existing.cursor < this.live.cursor }
            : {}),
        }, true);
      } catch (error) {
        this.discardDraft(draft);
        throw error;
      }
    }
    validateIntentSubmission(this.live.window, submission);
    if (this.live.expiredReceiptKeys.has(key)
      || this.historicalSubmissionKeys.has(key)
      || this.historicalInterestCommands.has(key)
      || this.live.controls.has(key)
      || this.historyLookup?.gameplaySubmission(
        submission.participantId,
        submission.submissionId,
      )
      || this.historyLookup?.interestCommand(
        submission.participantId,
        submission.submissionId,
      ) !== undefined
      || this.historyLookup?.controlTransition?.(
        submission.participantId,
        submission.submissionId,
      ) !== undefined) {
      throw new SessionConflictError('unknown_submission', 'receipt retention has expired');
    }
    if (this.sessionView(this.live.reducerState).status !== 'playing') {
      throw new SessionAdvanceError('terminal', 'session is already terminal');
    }
    const classificationDraft = this.isolation.fork(this.live.reducerState);
    let effect: CommandEffect<TState>;
    try {
      effect = this.options.classifyCommand(
        classificationDraft,
        structuredClone(submission.command),
        {
          sessionId: this.options.sessionId,
          participantId: submission.participantId,
          submissionId: submission.submissionId,
          cursor: this.live.cursor,
          tick: this.live.tick,
        },
      );
      if (!effect || (effect.kind !== 'interaction' && effect.kind !== 'intent')) {
        throw new TypeError('classifyCommand must return an interaction or intent effect');
      }
      if (effect.kind === 'intent') {
        this.isolation.discard?.(classificationDraft);
        const prepared = this.prepareIntent(submission, effect.action);
        return {
          ...prepared,
          result: { ...prepared.result, effect: 'intent' },
        };
      }
      if (effect.state !== classificationDraft) {
        this.isolation.discard?.(classificationDraft);
      }
      return this.prepareInteraction(submission, canonicalCommand, effect.state);
    } catch (error) {
      if (effect!?.kind !== 'interaction') this.isolation.discard?.(classificationDraft);
      throw error;
    }
  }

  prepareIngest(submission: CommandSubmission<TCommand>): Prepared<IngestReceipt, TView> {
    const prepared = this.prepareIntent(submission);
    return prepared;
  }

  private prepareIntent(
    submission: CommandSubmission<TCommand>,
    classifiedAction?: SubmittedAction,
  ): Prepared<IngestReceipt, TView> {
    if (submission === null || typeof submission !== 'object' || Array.isArray(submission)) {
      throw new IntentCollectionError('invalid_submission', 'submission must be an object');
    }
    if (submission.protocol !== PROTOCOL_ID || submission.protocolVersion !== PROTOCOL_VERSION) {
      throw new IntentCollectionError(
        'invalid_protocol',
        `expected ${PROTOCOL_ID} ${PROTOCOL_VERSION}`,
      );
    }
    if (submission.sessionId !== this.options.sessionId) {
      throw new IntentCollectionError(
        'wrong_session',
        'submission session does not match endpoint',
      );
    }
    const key = receiptKey(submission.participantId, submission.submissionId);
    let canonicalCommand: string;
    try {
      canonicalCommand = canonicalJson(submission.command);
    } catch (error) {
      throw new IntentCollectionError(
        'invalid_submission',
        error instanceof Error ? error.message : 'submission command must contain plain JSON',
      );
    }
    if (this.header.signaturePolicy !== undefined) {
      const hasClientTime = submission.clientTime !== undefined;
      const hasPrevious = submission.prevChainHash !== undefined;
      if (hasClientTime !== hasPrevious || (submission.sig !== undefined && !hasClientTime)) {
        throw new IntentCollectionError(
          'invalid_submission',
          'signed sessions require both clientTime and prevChainHash, with sig optional',
        );
      }
      if (hasClientTime) {
        if (!Number.isSafeInteger(submission.clientTime) || submission.clientTime! < 0) {
          throw new IntentCollectionError(
            'invalid_submission',
            'clientTime must be a non-negative safe integer',
          );
        }
        try {
          signatureBytesFromBase64(submission.prevChainHash!, 'prevChainHash', 32);
          if (submission.sig !== undefined) {
            signatureBytesFromBase64(submission.sig, 'sig', 64);
          }
        } catch (error) {
          throw new IntentCollectionError(
            'invalid_submission',
            error instanceof Error ? error.message : String(error),
          );
        }
      }
    }
    const existing = this.live.receipts.get(key);
    if (existing) {
      if (existing.canonicalCommand !== canonicalCommand
        || existing.tickId !== submission.tickId
        || existing.cursor !== submission.revision) {
        throw new SessionConflictError('submission id was reused with different content or cursor');
      }
      if (existing.receipt.effect !== 'intent') {
        throw new SessionConflictError(
          'submission id was previously accepted as an interaction',
        );
      }
      const draft = this.forkLive();
      try {
        const duplicate: IngestReceipt = {
          status: 'duplicate',
          participantId: existing.receipt.participantId,
          submissionId: existing.receipt.submissionId,
          cursor: existing.receipt.cursor,
          tick: existing.receipt.tick,
          submittedParticipants: existing.receipt.submittedParticipants,
          awaitingParticipants: existing.receipt.awaitingParticipants,
          resolved: existing.cursor < this.live.cursor,
        };
        return this.makePrepared(
          draft,
          [],
          [],
          duplicate,
          true,
        );
      } catch (error) {
        this.discardDraft(draft);
        throw error;
      }
    }
    validateIntentSubmission(this.live.window, submission);
    if (this.sessionView(this.live.reducerState).status !== 'playing') {
      throw new SessionAdvanceError('terminal', 'session is already terminal');
    }
    if (this.live.expiredReceiptKeys.has(key)
      || this.historicalSubmissionKeys.has(key)
      || this.historicalInterestCommands.has(key)
      || this.historyLookup?.gameplaySubmission(
        submission.participantId,
        submission.submissionId,
      )
      || this.historyLookup?.interestCommand(
        submission.participantId,
        submission.submissionId,
      ) !== undefined) {
      throw new SessionConflictError(
        'unknown_submission',
        'receipt retention has expired',
      );
    }
    const preview = actionCopy(classifiedAction ?? this.options.commandToAction!(submission.command, {
      sessionId: this.options.sessionId,
      participantId: submission.participantId,
      submissionId: submission.submissionId,
      cursor: this.live.cursor,
      tick: this.live.tick,
    }));
    if (preview.seat !== undefined && preview.seat !== submission.participantId) {
      throw new SessionConflictError('a participant command cannot impersonate another seat');
    }
    if (preview.verifiedPayload !== undefined) {
      throw new SessionConflictError('verifiedPayload is reserved for the session verifier');
    }
    if (preview.commit && preview.reveal) {
      throw new SessionConflictError('commit and reveal are mutually exclusive');
    }
    if (preview.commit) {
      try {
        assertCommitmentEnvelope(preview.commit);
      } catch (error) {
        throw new SessionConflictError(
          `invalid commitment envelope: `
          + `${error instanceof Error ? error.message : String(error)}`,
        );
      }
      const expected = this.live.nextCommitmentIds.get(submission.participantId) ?? 0;
      if (preview.commit.commitmentId !== expected) {
        throw new SessionConflictError(
          `commitmentId ${preview.commit.commitmentId} must be ${expected}`,
        );
      }
      const open = [...this.live.commitments.values()].filter(
        (commitment) => commitment.seat === submission.participantId
          && !commitment.revealed,
      ).length;
      if (open >= this.limits.maxOpenCommitmentsPerSeat) {
        throw new SessionConflictError(
          `seat ${submission.participantId} reached maxOpenCommitmentsPerSeat`,
        );
      }
    }
    if (preview.reveal) {
      const commitment = this.live.commitments.get(
        commitmentKey(submission.participantId, preview.reveal.commitmentId),
      );
      if (!commitment || commitment.revealed) {
        throw new SessionConflictError('reveal references an unknown or revealed commitment');
      }
      try {
        createCommitmentHash(
          {
            sessionId: this.options.sessionId,
            seat: submission.participantId,
            commitmentId: commitment.envelope.commitmentId,
            windowRef: commitment.windowRef,
          },
          preview.reveal.salt,
          preview.reveal.payload,
        );
      } catch (error) {
        throw new SessionConflictError(
          `invalid reveal envelope: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    if (this.options.reducer.validateCommand) {
      const validationState = this.isolation.fork(this.live.reducerState);
      try {
        this.options.reducer.validateCommand(
          validationState,
          submission.participantId,
          structuredClone(preview),
        );
      } catch (error) {
        throw new IntentCollectionError(
          'illegal_command',
          `command rejected by reducer (${error instanceof Error
            ? error.message
            : String(error)})`,
          error,
        );
      } finally {
        this.isolation.discard?.(validationState);
      }
    }
    const collected = collectIntent(this.live.window, submission);
    const draft = this.forkLive();
    draft.window = structuredClone(collected.window);
    const submittedParticipants = draft.window.participants.filter(
      (seat) => Object.hasOwn(draft.window.intents, seat),
    );
    const awaitingParticipants = draft.window.participants.filter(
      (seat) => !Object.hasOwn(draft.window.intents, seat),
    );
    const receipt: IngestReceipt = {
      status: 'accepted',
      participantId: submission.participantId,
      submissionId: submission.submissionId,
      cursor: draft.cursor,
      tick: draft.tick,
      submittedParticipants,
      awaitingParticipants,
      resolved: false,
    };
    draft.receipts.set(key, {
      canonicalCommand,
      tickId: submission.tickId,
      receipt: { ...receipt, effect: 'intent' },
      cursor: draft.cursor,
    });
    draft.intentActions.set(key, structuredClone(preview));
    try {
      return this.makePrepared(draft, [{
        kind: 'intent-accepted',
        tick: draft.tick,
        revision: draft.cursor,
        participantId: submission.participantId,
        submissionId: submission.submissionId,
        command: structuredClone(submission.command),
        canonicalCommand,
        action: structuredClone(preview),
        ...(submission.clientTime === undefined ? {} : { clientTime: submission.clientTime }),
        ...(submission.prevChainHash === undefined
          ? {}
          : { prevChainHash: submission.prevChainHash }),
        ...(submission.sig === undefined ? {} : { sig: submission.sig }),
      }], [], receipt);
    } catch (error) {
      this.discardDraft(draft);
      throw error;
    }
  }

  private mapIntents(
    draft: KernelState<TState, TCommand, TView>,
    intents: readonly CollectedIntent<TCommand>[],
  ): {
    inputs: CanonicalInput[];
    warnings: SessionWarning[];
    rejection?: Omit<Extract<SessionEvent, { kind: 'rejection' }>, keyof SessionEventBase>;
  } {
    const inputs: CanonicalInput[] = [];
    const warnings: SessionWarning[] = [];
    const commitments = cloneMapValues(draft.commitments);
    const nextCommitmentIds = new Map(draft.nextCommitmentIds);
    const seenSalts = new Map(draft.seenSalts);
    for (const intent of intents) {
      const context: CommandContext = {
        sessionId: this.options.sessionId,
        participantId: intent.participantId,
        submissionId: intent.submissionId,
        cursor: draft.cursor,
        tick: draft.tick,
      };
      const frozen = draft.intentActions.get(
        receiptKey(intent.participantId, intent.submissionId),
      );
      if (frozen === undefined && this.options.commandToAction === undefined) {
        throw new SessionConflictError(
          'historical pending command has no frozen canonical action',
        );
      }
      const action = actionCopy(
        frozen ?? this.options.commandToAction!(intent.command, context),
      );
      if (action.seat !== undefined && action.seat !== intent.participantId) {
        throw new SessionConflictError('a participant command cannot impersonate another seat');
      }
      action.seat ??= intent.participantId;
      if (action.verifiedPayload !== undefined) {
        throw new SessionConflictError('verifiedPayload is reserved for the session verifier');
      }
      if (action.commit && action.reveal) {
        throw new SessionConflictError('commit and reveal are mutually exclusive');
      }
      if (action.commit) {
        assertCommitmentEnvelope(action.commit);
        const expected = nextCommitmentIds.get(intent.participantId) ?? 0;
        if (action.commit.commitmentId !== expected) {
          throw new SessionConflictError(
            `commitmentId ${action.commit.commitmentId} must be ${expected}`,
          );
        }
        commitments.set(commitmentKey(intent.participantId, expected), {
          envelope: structuredClone(action.commit),
          seat: intent.participantId,
          windowRef: draft.tick,
          revealed: false,
        });
        nextCommitmentIds.set(intent.participantId, expected + 1);
      }
      if (action.reveal) {
        const identity = commitmentKey(
          intent.participantId,
          action.reveal.commitmentId,
        );
        const priorIdentity = seenSalts.get(action.reveal.salt)
          ?? this.historyLookup?.saltIdentity(action.reveal.salt);
        if (priorIdentity !== undefined && priorIdentity !== identity) {
          warnings.push({
            code: 'salt_reuse',
            message: 'commitment salt was reused within this session',
            participantId: intent.participantId,
            commitmentId: action.reveal.commitmentId,
          });
        } else {
          seenSalts.set(action.reveal.salt, identity);
        }
        const key = commitmentKey(intent.participantId, action.reveal.commitmentId);
        const commitment = commitments.get(key);
        if (!commitment || commitment.revealed) {
          throw new SessionConflictError('reveal references an unknown or revealed commitment');
        }
        const actual = createCommitmentHash(
          {
            sessionId: this.options.sessionId,
            seat: intent.participantId,
            commitmentId: commitment.envelope.commitmentId,
            windowRef: commitment.windowRef,
          },
          action.reveal.salt,
          action.reveal.payload,
        );
        if (actual !== commitment.envelope.hash) {
          draft.seenSalts = seenSalts;
          return {
            inputs,
            warnings,
            rejection: {
              kind: 'rejection',
              code: 'commit_mismatch',
              tick: draft.tick,
              participantId: intent.participantId,
              submissionId: intent.submissionId,
              commitmentId: action.reveal.commitmentId,
              scheme: COMMITMENT_SCHEME,
              attemptedReveal: {
                salt: action.reveal.salt,
                payload: structuredClone(action.reveal.payload),
              },
              canonicalCommand: canonicalJson(intent.command),
              cursor: draft.cursor,
              ...(intent.clientTime === undefined ? {} : { clientTime: intent.clientTime }),
              ...(intent.prevChainHash === undefined
                ? {}
                : { prevChainHash: intent.prevChainHash }),
              ...(intent.sig === undefined ? {} : { sig: intent.sig }),
            },
          };
        }
        commitment.revealed = true;
        action.verifiedPayload = structuredClone(action.reveal.payload);
      }
      inputs.push({
        participantId: intent.participantId,
        submissionId: intent.submissionId,
        canonicalCommand: canonicalJson(intent.command),
        cursor: draft.cursor,
        action,
        ...(intent.clientTime === undefined ? {} : { clientTime: intent.clientTime }),
        ...(intent.prevChainHash === undefined
          ? {}
          : { prevChainHash: intent.prevChainHash }),
        ...(intent.sig === undefined ? {} : { sig: intent.sig }),
      });
    }
    draft.commitments = commitments;
    draft.nextCommitmentIds = nextCommitmentIds;
    draft.seenSalts = seenSalts;
    return { inputs, warnings };
  }

  private resolveOnce(
    draft: KernelState<TState, TCommand, TView>,
    cause: 'complete' | 'timeout' | 'tick',
    forcedInputs?: readonly CanonicalInput[],
  ): {
    event?: Omit<Extract<SessionEvent, { kind: 'resolution' }>, keyof SessionEventBase>;
    rejection?: Omit<Extract<SessionEvent, { kind: 'rejection' }>, keyof SessionEventBase>;
    deltas: ObservationDelta<TView>[];
    warnings: SessionWarning[];
  } {
    const intents = draft.window.participants
      .filter((seat) => Object.hasOwn(draft.window.intents, seat))
      .map((seat) => draft.window.intents[seat]!);
    if (cause === 'complete' && intents.length !== draft.window.participants.length) {
      throw new SessionAdvanceError('not_ready', 'the current intent window is not complete');
    }
    const collectedInputs = this.mapIntents(draft, intents);
    const mapped = forcedInputs && !collectedInputs.rejection
      ? {
        inputs: [...collectedInputs.inputs, ...forcedInputs],
        warnings: collectedInputs.warnings,
      }
      : collectedInputs;
    if ('rejection' in mapped && mapped.rejection) {
      const rejectedSeat = mapped.rejection.participantId;
      const nextIntents = { ...draft.window.intents };
      delete nextIntents[rejectedSeat];
      draft.window = { ...draft.window, intents: nextIntents };
      draft.receipts.delete(receiptKey(
        mapped.rejection.participantId,
        mapped.rejection.submissionId,
      ));
      return { rejection: mapped.rejection, deltas: [], warnings: mapped.warnings };
    }
    draft.reducerState = advanceTick(
      this.options.reducer,
      draft.reducerState,
      mapped.inputs.map((entry) => entry.action),
    );
    const resolvedTick = draft.tick;
    const resolvedCursor = draft.cursor;
    const acknowledgements: ObservationAcknowledgement[] = mapped.inputs.flatMap(
      ({ participantId, submissionId }) => (
        participantId === null || submissionId === null
          ? []
          : [{ participantId, submissionId }]
      ),
    );
    draft.cursor++;
    draft.tick++;
    const view = this.options.reducer.replayMetrics === undefined
      ? this.options.reducer.view(draft.reducerState)
      : this.sessionView(draft.reducerState);
    const replayMetrics = this.replayMetrics(draft.reducerState, view);
    const deltas: ObservationDelta<TView>[] = [];
    for (const seat of this.options.seats) {
      const next = this.viewFor(draft.reducerState, seat);
      const revision = (draft.viewRevisions.get(seat) ?? 0) + 1;
      const canonicalNext = canonicalSessionView(next);
      const nextSnapshot = structuredClone(next);
      draft.views.set(seat, nextSnapshot);
      draft.viewCanonical.set(seat, canonicalNext);
      draft.viewRevisions.set(seat, revision);
      const scopes = [...draft.interestScopes.values()].filter(
        (scope) => scope.participantId === seat,
      );
      for (const scope of scopes) {
        const scoped = this.scopedView(nextSnapshot, scope, draft.cursor, draft.tick);
        const unchanged = scope.canonical === scoped.canonical;
        const encoded = this.encodedObservation(
          scope.view,
          scoped.view,
          scoped.canonical,
          unchanged,
          scope.patchBackoffRemaining,
          scope.patchBackoffWindow,
        );
        deltas.push({
          seat,
          scopeId: scope.scopeId,
          ...(scope.declared
            ? { interest: { declaration: structuredClone(scope.declaration) } }
            : {}),
          transitionRevision: draft.transitionRevision + 1,
          viewRevision: revision,
          tick: draft.tick,
          codec: encoded.codec,
          origin: 'resolution',
          acknowledgements: structuredClone(acknowledgements),
          rejections: [],
          body: encoded.body,
          viewDigest: fnv1a(scoped.canonical),
        });
        scope.view = scoped.view;
        scope.canonical = scoped.canonical;
        scope.patchBackoffRemaining = encoded.patchBackoffRemaining;
        scope.patchBackoffWindow = encoded.patchBackoffWindow;
      }
    }
    draft.window = createIntentWindow(
      this.options.sessionId,
      draft.cursor,
      this.validatedParticipantsForView(view),
    );
    this.evictReceipts(draft);
    return {
      event: {
        kind: 'resolution',
        tick: resolvedTick,
        cursor: resolvedCursor,
        cause,
        consumed: intents.map(({ participantId, submissionId }) => ({
          participantId,
          submissionId,
        })),
        inputs: mapped.inputs.map((entry) => structuredClone(entry)),
        ...(forcedInputs?.[0] === undefined
          ? {}
          : { systemInput: structuredClone(forcedInputs[0]) }),
        result: {
          status: view.status,
          stars: view.stars ?? null,
          actionsUsed: replayMetrics.actionsUsed,
        },
      },
      deltas,
      warnings: mapped.warnings,
    };
  }

  private evictReceipts(draft: KernelState<TState, TCommand, TView>): void {
    const oldest = draft.cursor - this.limits.receiptRetention;
    for (const [key, receipt] of draft.receipts) {
      if (receipt.cursor < oldest) {
        draft.receipts.delete(key);
        draft.expiredReceiptKeys.add(key);
      }
    }
    const maximumTombstones = Math.max(
      this.options.seats.length,
      this.options.seats.length * Math.max(1, this.limits.receiptRetention),
    );
    while (draft.expiredReceiptKeys.size > maximumTombstones) {
      const first = draft.expiredReceiptKeys.values().next().value as string | undefined;
      if (first === undefined) break;
      draft.expiredReceiptKeys.delete(first);
    }
  }

  private rejectionDeltas(
    draft: KernelState<TState, TCommand, TView>,
    rejection: Pick<
      Extract<SessionEvent, { kind: 'rejection' }>,
      'tick' | 'participantId' | 'submissionId' | 'code'
    >,
  ): ObservationDelta<TView>[] {
    const transitionRevision = draft.transitionRevision + 1;
    return [...draft.interestScopes.values()].map((scope) => {
      const seat = scope.participantId;
      return {
        seat,
        scopeId: scope.scopeId,
        ...(scope.declared
          ? { interest: { declaration: structuredClone(scope.declaration) } }
          : {}),
        transitionRevision,
        viewRevision: draft.viewRevisions.get(seat)!,
        tick: draft.tick,
        codec: 'v2',
        origin: 'resolution',
        acknowledgements: [],
        rejections: [{
          seat,
          transitionRevision,
          tick: rejection.tick,
          participantId: rejection.participantId,
          submissionId: rejection.submissionId,
          code: rejection.code,
        }],
        body: { kind: 'unchanged' },
        viewDigest: fnv1a(scope.canonical),
      };
    });
  }

  private rejectionNoticesSince(
    seat: string,
    afterTransitionRevision: number,
  ): ObservationRejectionNotice[] {
    if (!this.options.seats.includes(seat)) throw new RangeError(`unknown seat ${seat}`);
    return this.live.rejectionHistory.flatMap((rejection) => (
      rejection.transitionRevision > afterTransitionRevision
      ? [{
        seat,
        ...structuredClone(rejection),
      }]
      : []
    ));
  }

  prepareAdvance(target?: number): Prepared<AdvanceSummary<TView>, TView> {
    const draft = this.forkLive();
    const rawEvents: RawSessionEvent[] = [];
    const deltas: ObservationDelta<TView>[] = [];
    const rejections: ObservationRejectionNotice[] = [];
    const warnings: SessionWarning[] = [];
    try {
      const currentView = this.sessionView(draft.reducerState);
      if (currentView.status !== 'playing') {
        throw new SessionAdvanceError('terminal', 'session is already terminal');
      }
      let requested = 1;
      let partial = false;
      if (this.options.cadence.mode === 'turns') {
        if (target !== undefined) {
          throw new SessionAdvanceError('invalid_target', 'target is forbidden in turns mode');
        }
      } else {
        if (target === undefined) target = draft.tick;
        if (!Number.isSafeInteger(target) || target < 0) {
          throw new SessionAdvanceError('invalid_target', 'target must be a non-negative safe integer');
        }
        if (target < draft.tick) {
          throw new SessionAdvanceError('stale_target', 'target precedes the current tick');
        }
        const ready = draft.window.participants.every(
          (seat) => Object.hasOwn(draft.window.intents, seat),
        );
        if (this.tickTimeoutPolicy !== undefined && !ready) {
          const deadline = draft.tick + this.tickTimeoutPolicy.windowTicks;
          if (target >= deadline) {
            throw new SessionAdvanceError(
              'not_ready',
              `open window reached tick ${deadline}; prepareTimeout is required`,
            );
          }
          requested = 0;
        }
        if (target - draft.tick > this.limits.maxFutureTicks) {
          throw new SessionAdvanceError(
            'invalid_target',
            'target exceeds maxFutureTicks',
          );
        }
        if (requested !== 0) {
          requested = target - draft.tick + 1;
          if (requested > this.limits.maxCatchUpTicks) {
            requested = this.limits.maxCatchUpTicks;
            partial = true;
          }
        }
      }
      let resolutions = 0;
      for (let index = 0; index < requested; index++) {
        const ready = draft.window.participants.every(
          (seat) => Object.hasOwn(draft.window.intents, seat),
        );
        const cause = this.options.cadence.mode === 'turns'
          ? 'complete'
          : ready ? 'complete' : 'tick';
        const resolved = this.resolveOnce(draft, cause);
        warnings.push(...resolved.warnings);
        if (resolved.rejection) {
          rawEvents.push(resolved.rejection);
          rejections.push(...this.options.seats.map((seat) => ({
            seat,
            transitionRevision: this.live.transitionRevision + 1,
            tick: resolved.rejection!.tick,
            participantId: resolved.rejection!.participantId,
            submissionId: resolved.rejection!.submissionId,
            code: resolved.rejection!.code,
          })));
          deltas.push(...this.rejectionDeltas(draft, resolved.rejection));
          break;
        }
        if (resolved.event) {
          rawEvents.push(resolved.event);
          deltas.push(...resolved.deltas);
          resolutions++;
        }
        if (this.sessionView(draft.reducerState).status !== 'playing') break;
        if (this.tickTimeoutPolicy !== undefined
          && !draft.window.participants.every(
            (seat) => Object.hasOwn(draft.window.intents, seat),
          )) {
          partial ||= index + 1 < requested;
          break;
        }
      }
      const digest = this.digestState(draft);
      const checkpointDue = resolutions > 0
        && draft.tick - draft.lastCheckpointTick >= this.limits.checkpointInterval;
      if (checkpointDue || rawEvents.at(-1)?.kind === 'rejection') {
        rawEvents.push({ kind: 'checkpoint', tick: draft.tick, digest });
        draft.lastCheckpointTick = draft.tick;
      }
      const result: AdvanceSummary<TView> = {
        resolutions,
        partial,
        cursor: draft.cursor,
        tick: draft.tick,
        digest,
        deltas,
        rejections,
        warnings,
      };
      return this.makePrepared(draft, rawEvents, deltas, result, requested === 0);
    } catch (error) {
      this.discardDraft(draft);
      throw error;
    }
  }

  prepareTimeout(
    timeout: TimeoutInput,
    forcedInput?: SubmittedAction,
  ): Prepared<AdvanceSummary<TView>, TView> {
    if (!isObjectRecord(timeout)) {
      throw new TypeError('timeout must be an object');
    }
    if (typeof timeout.timeoutId !== 'string' || timeout.timeoutId.length === 0) {
      throw new TypeError('timeoutId must be a non-empty string');
    }
    if (typeof timeout.reason !== 'string' || timeout.reason.length === 0) {
      throw new TypeError('timeout reason must be a non-empty string');
    }
    if (timeout.timeoutPolicyRef !== undefined
      && (typeof timeout.timeoutPolicyRef !== 'string'
        || timeout.timeoutPolicyRef.length === 0)) {
      throw new TypeError('timeoutPolicyRef must be a non-empty string');
    }
    const policy = this.tickTimeoutPolicy;
    if (policy === undefined) {
      if (!Number.isSafeInteger(timeout.tick) || timeout.tick !== this.live.tick) {
        throw new SessionAdvanceError('stale_target', 'timeout tick must equal the open tick');
      }
    } else {
      if (timeout.timeoutPolicyRef !== GAOS_TIMEOUT_POLICY_REF) {
        throw new SessionConflictError(
          `timeoutPolicyRef must be ${GAOS_TIMEOUT_POLICY_REF}`,
        );
      }
      if (!Number.isSafeInteger(timeout.tick)
        || timeout.tick !== this.live.cursor + policy.windowTicks) {
        throw new SessionAdvanceError(
          'stale_target',
          'timeout tick must equal windowRef + timeoutPolicy.windowTicks',
        );
      }
    }
    const participantId = timeout.participantId ?? null;
    if (participantId !== null) {
      if (!this.live.window.participants.includes(participantId)) {
        throw new SessionConflictError('timeout participant is not eligible in the open window');
      }
      if (Object.hasOwn(this.live.window.intents, participantId)) {
        throw new SessionConflictError('timeout participant already submitted in the open window');
      }
    }
    let derivedInput: SubmittedAction;
    if (this.options.timeoutToAction === undefined) {
      if (this.header.signaturePolicy !== undefined) {
        throw new SessionConflictError(
          'signed sessions require timeoutToAction for timeout transitions',
        );
      }
      if (!isObjectRecord(forcedInput)) {
        throw new TypeError('forcedInput must be an object');
      }
      derivedInput = forcedInput;
    } else {
      derivedInput = this.options.timeoutToAction({
        sessionId: this.header.sessionId,
        game: structuredClone(this.header.game),
        levelId: this.header.levelId,
        ...(this.header.levelVersion === undefined
          ? {}
          : { levelVersion: this.header.levelVersion }),
        level: structuredClone(this.header.level),
        seed: this.header.seedPolicy === GAOS_REPLAY_DERIVED_SEEDS
          ? runLevelSeed(this.header.seed, 0)
          : this.header.seed,
        participantId,
        windowRef: this.live.cursor,
      }, structuredClone(timeout));
      if (!isObjectRecord(derivedInput)) {
        throw new TypeError('timeoutToAction must return a SubmittedAction object');
      }
      if (forcedInput !== undefined
        && canonicalJson(forcedInput as unknown as JsonValue)
          !== canonicalJson(derivedInput as unknown as JsonValue)) {
        throw new SessionConflictError(
          'forcedInput does not match timeoutToAction derivation',
        );
      }
    }
    if (derivedInput.seat !== undefined) {
      if (!this.live.window.participants.includes(derivedInput.seat)) {
        throw new SessionConflictError('timeout system input names a seat outside the open window');
      }
      if (participantId === null) {
        throw new SessionConflictError(
          'window timeout system input cannot name a participant seat',
        );
      }
      if (derivedInput.seat !== participantId) {
        throw new SessionConflictError('timeout system input cannot impersonate another seat');
      }
    }
    if (derivedInput.commit !== undefined
      || derivedInput.reveal !== undefined
      || derivedInput.verifiedPayload !== undefined) {
      throw new SessionConflictError(
        'timeout system input cannot carry commitment verification fields',
      );
    }
    const draft = this.forkLive();
    try {
      if (this.sessionView(draft.reducerState).status !== 'playing') {
        throw new SessionAdvanceError('terminal', 'session is already terminal');
      }
      const windowRef = draft.cursor;
      const action = actionCopy(derivedInput);
      if (participantId !== null) action.seat ??= participantId;
      const canonical: CanonicalInput = {
        participantId,
        submissionId: null,
        action,
      };
      const resolved = this.resolveOnce(draft, 'timeout', [canonical]);
      const rawEvents: RawSessionEvent[] = [{
        kind: 'timeout',
        tick: timeout.tick,
        timeoutId: timeout.timeoutId,
        windowRef,
        participantId,
        reason: timeout.reason,
        ...(timeout.timeoutPolicyRef === undefined
          ? {}
          : { timeoutPolicyRef: timeout.timeoutPolicyRef }),
      }];
      if (resolved.rejection) rawEvents.push(resolved.rejection);
      if (resolved.event) rawEvents.push(resolved.event);
      const deltas = resolved.deltas;
      const rejections: ObservationRejectionNotice[] = resolved.rejection
        ? this.options.seats.map((seat) => ({
          seat,
          transitionRevision: this.live.transitionRevision + 1,
          tick: resolved.rejection!.tick,
          participantId: resolved.rejection!.participantId,
          submissionId: resolved.rejection!.submissionId,
          code: resolved.rejection!.code,
        }))
        : [];
      if (resolved.rejection) deltas.push(...this.rejectionDeltas(draft, resolved.rejection));
      const digest = this.digestState(draft);
      const checkpointDue = resolved.event
        && draft.tick - draft.lastCheckpointTick >= this.limits.checkpointInterval;
      if (checkpointDue || resolved.rejection) {
        rawEvents.push({ kind: 'checkpoint', tick: draft.tick, digest });
        draft.lastCheckpointTick = draft.tick;
      }
      const result: AdvanceSummary<TView> = {
        resolutions: resolved.event ? 1 : 0,
        partial: false,
        cursor: draft.cursor,
        tick: draft.tick,
        digest,
        deltas,
        rejections,
        warnings: resolved.warnings,
      };
      return this.makePrepared(draft, rawEvents, deltas, result);
    } catch (error) {
      this.discardDraft(draft);
      throw error;
    }
  }

  prepareExtension(lane: string, record: JsonObject): Prepared<void, TView> {
    if (this.sessionView(this.live.reducerState).status !== 'playing') {
      throw new SessionAdvanceError('terminal', 'session is already terminal');
    }
    if (typeof lane !== 'string' || lane.length === 0) {
      throw new TypeError('lane must be a non-empty string');
    }
    if (!isObjectRecord(record)) {
      throw new TypeError('extension record must be a JSON object');
    }
    const canonical = canonicalJson(record);
    if (utf8Encoder.encode(canonical).length > this.limits.maxExtensionBytes) {
      throw new RangeError('extension record exceeds maxExtensionBytes');
    }
    const draft = this.forkLive();
    try {
      return this.makePrepared(draft, [{
        kind: 'extension',
        tick: draft.tick,
        lane,
        record: structuredClone(record),
      }], [], undefined);
    } catch (error) {
      this.discardDraft(draft);
      throw error;
    }
  }

  prepareControlTransition(
    input: ControlTransitionInput,
  ): Prepared<ControlTransitionReceipt, TView> {
    if (this.options.applyControlTransition === undefined) {
      throw new SessionConflictError('session has no control-transition reducer');
    }
    if (!isObjectRecord(input)) throw new TypeError('control transition must be an object');
    if (!this.options.seats.includes(input.participantId)) {
      throw new SessionConflictError('control transition names an unknown participant');
    }
    return this.prepareControl({ kind: 'seat', input }) as Prepared<ControlTransitionReceipt, TView>;
  }

  prepareHostControlTransition(input: HostControlTransitionInput): Prepared<HostControlTransitionReceipt, TView> {
    if (this.options.applyHostControlTransition === undefined || this.header.hostControl !== 'gaos.host-control.v1') {
      throw new SessionConflictError('session has no host-control capability; create a new session to enable it');
    }
    if (!isObjectRecord(input) || typeof input.actorId !== 'string' || !input.actorId.trim()) {
      throw new TypeError('host control actorId must be a non-empty string');
    }
    return this.prepareControl({ kind: 'host', input }) as Prepared<HostControlTransitionReceipt, TView>;
  }

  private prepareControl(actor: { kind: 'seat'; input: ControlTransitionInput } | { kind: 'host'; input: HostControlTransitionInput }):
    Prepared<ControlTransitionReceipt | HostControlTransitionReceipt, TView> {
    const { input } = actor;
    const identity = actor.kind === 'host' ? { actorId: actor.input.actorId } : { participantId: actor.input.participantId };
    if (typeof input.controlId !== 'string' || !input.controlId.trim()) {
      throw new TypeError('controlId must be a non-empty string');
    }
    let canonicalControl: string;
    try {
      canonicalControl = canonicalJson(input.control);
    } catch (error) {
      throw new TypeError(
        error instanceof Error ? error.message : 'control must contain plain JSON',
      );
    }
    const key = actor.kind === 'host'
      ? hostControlKey(actor.input.actorId, input.controlId)
      : receiptKey(actor.input.participantId, input.controlId);
    if (actor.kind === 'seat' && (this.live.receipts.has(key)
      || this.historicalSubmissionKeys.has(key)
      || this.historyLookup?.gameplaySubmission(actor.input.participantId, input.controlId))) {
      throw new SessionConflictError(
        'controlId was previously used by a command submission',
      );
    }
    const existing = (actor.kind === 'host' ? this.live.hostControls : this.live.controls).get(key);
    const durableCanonical = existing?.canonicalControl
      ?? (actor.kind === 'host'
        ? this.historyLookup?.hostControlTransition?.(actor.input.actorId, input.controlId)
        : this.historyLookup?.controlTransition?.(actor.input.participantId, input.controlId));
    if (durableCanonical !== undefined) {
      if (durableCanonical !== canonicalControl) {
        throw new SessionConflictError(
          'controlId was reused with different canonical content',
        );
      }
      const receipt: ControlTransitionReceipt | HostControlTransitionReceipt = existing
        ? { ...existing.receipt, status: 'duplicate' }
        : {
          status: 'duplicate',
          ...identity,
          controlId: input.controlId,
          transitionRevision: this.live.transitionRevision,
          cursor: this.live.cursor,
          tick: this.live.tick,
        };
      const draft = this.forkLive();
      try {
        return this.makePrepared(draft, [], [], receipt, true);
      } catch (error) {
        this.discardDraft(draft);
        throw error;
      }
    }
    if (this.sessionView(this.live.reducerState).status !== 'playing') {
      throw new SessionAdvanceError('terminal', 'session is already terminal');
    }
    const draft = this.forkLive();
    try {
      const context = { sessionId: this.options.sessionId, controlId: input.controlId, cursor: draft.cursor, tick: draft.tick };
      draft.reducerState = actor.kind === 'host'
        ? this.options.applyHostControlTransition!(draft.reducerState, structuredClone(input.control), { ...context, actorId: actor.input.actorId })
        : this.options.applyControlTransition!(draft.reducerState, structuredClone(input.control), { ...context, participantId: actor.input.participantId });
      const fullView = this.sessionView(draft.reducerState);
      this.validatedParticipantsForView(fullView);
      const deltas: ObservationDelta<TView>[] = [];
      for (const seat of this.options.seats) {
        const next = this.viewFor(draft.reducerState, seat);
        const revision = (draft.viewRevisions.get(seat) ?? 0) + 1;
        const canonicalNext = canonicalSessionView(next);
        const nextSnapshot = structuredClone(next);
        draft.views.set(seat, nextSnapshot);
        draft.viewCanonical.set(seat, canonicalNext);
        draft.viewRevisions.set(seat, revision);
        for (const scope of draft.interestScopes.values()) {
          if (scope.participantId !== seat) continue;
          const scoped = this.scopedView(nextSnapshot, scope, draft.cursor, draft.tick);
          const encoded = this.encodedObservation(
            scope.view,
            scoped.view,
            scoped.canonical,
            scope.canonical === scoped.canonical,
            scope.patchBackoffRemaining,
            scope.patchBackoffWindow,
          );
          deltas.push({
            seat,
            scopeId: scope.scopeId,
            ...(scope.declared
              ? { interest: { declaration: structuredClone(scope.declaration) } }
              : {}),
            transitionRevision: draft.transitionRevision + 1,
            viewRevision: revision,
            tick: draft.tick,
            codec: encoded.codec,
            origin: 'control',
            acknowledgements: [],
            rejections: [],
            body: encoded.body,
            viewDigest: fnv1a(scoped.canonical),
          });
          scope.view = scoped.view;
          scope.canonical = scoped.canonical;
          scope.patchBackoffRemaining = encoded.patchBackoffRemaining;
          scope.patchBackoffWindow = encoded.patchBackoffWindow;
        }
      }
      const receipt: ControlTransitionReceipt | HostControlTransitionReceipt = {
        status: 'accepted',
        ...identity,
        controlId: input.controlId,
        transitionRevision: draft.transitionRevision + 1,
        cursor: draft.cursor,
        tick: draft.tick,
      };
      if ('actorId' in receipt) draft.hostControls.set(key, { canonicalControl, receipt: structuredClone(receipt) });
      else draft.controls.set(key, { canonicalControl, receipt: structuredClone(receipt) });
      const event = {
        tick: draft.tick,
        cursor: draft.cursor,
        controlId: input.controlId,
        control: structuredClone(input.control),
        canonicalControl,
        result: this.controlReplayResult(draft.reducerState),
      };
      return this.makePrepared(draft, [actor.kind === 'host'
        ? { ...event, kind: 'host-control-transition', actorId: actor.input.actorId }
        : { ...event, kind: 'control-transition', participantId: actor.input.participantId }], deltas, receipt);
    } catch (error) {
      this.discardDraft(draft);
      throw error;
    }
  }

  private controlReplayResult(state: TState): Extract<SessionEvent, { kind: 'resolution' }>['result'] {
    const view = this.options.reducer.replayMetrics === undefined
      ? this.options.reducer.view(state) : this.sessionView(state);
    return { status: view.status, stars: view.stars ?? null, actionsUsed: this.replayMetrics(state, view).actionsUsed };
  }

  private prepareInteraction(
    submission: CommandSubmission<TCommand>,
    canonicalCommand: string,
    nextState: TState,
  ): Prepared<CommandReceipt, TView> {
    const draft = this.forkLive();
    const priorDraft = draft.reducerState;
    try {
      draft.reducerState = nextState;
      this.draftForks.set(draft, nextState);
      if (priorDraft !== nextState) this.isolation.discard?.(priorDraft);
      const fullView = this.sessionView(draft.reducerState);
      const participants = this.validatedParticipantsForView(fullView);
      if (canonicalJson(participants) !== canonicalJson(draft.window.participants)) {
        throw new SessionConflictError(
          'interaction cannot change the participant set of the open window',
        );
      }
      const deltas: ObservationDelta<TView>[] = [];
      for (const seat of this.options.seats) {
        const next = this.viewFor(draft.reducerState, seat);
        const revision = (draft.viewRevisions.get(seat) ?? 0) + 1;
        const canonicalNext = canonicalSessionView(next);
        const nextSnapshot = structuredClone(next);
        draft.views.set(seat, nextSnapshot);
        draft.viewCanonical.set(seat, canonicalNext);
        draft.viewRevisions.set(seat, revision);
        for (const scope of draft.interestScopes.values()) {
          if (scope.participantId !== seat) continue;
          const scoped = this.scopedView(nextSnapshot, scope, draft.cursor, draft.tick);
          const encoded = this.encodedObservation(
            scope.view,
            scoped.view,
            scoped.canonical,
            scope.canonical === scoped.canonical,
            scope.patchBackoffRemaining,
            scope.patchBackoffWindow,
          );
          deltas.push({
            seat,
            scopeId: scope.scopeId,
            ...(scope.declared
              ? { interest: { declaration: structuredClone(scope.declaration) } }
              : {}),
            transitionRevision: draft.transitionRevision + 1,
            viewRevision: revision,
            tick: draft.tick,
            codec: encoded.codec,
            origin: 'interaction',
            acknowledgements: [{
              participantId: submission.participantId,
              submissionId: submission.submissionId,
            }],
            rejections: [],
            body: encoded.body,
            viewDigest: fnv1a(scoped.canonical),
          });
          scope.view = scoped.view;
          scope.canonical = scoped.canonical;
          scope.patchBackoffRemaining = encoded.patchBackoffRemaining;
          scope.patchBackoffWindow = encoded.patchBackoffWindow;
        }
      }
      const receipt: CommandReceipt = {
        status: 'accepted',
        effect: 'interaction',
        participantId: submission.participantId,
        submissionId: submission.submissionId,
        transitionRevision: draft.transitionRevision + 1,
        cursor: draft.cursor,
        tick: draft.tick,
      };
      draft.receipts.set(receiptKey(submission.participantId, submission.submissionId), {
        canonicalCommand,
        tickId: submission.tickId,
        receipt: structuredClone(receipt),
        cursor: draft.cursor,
      });
      return this.makePrepared(draft, [{
        kind: 'interaction',
        tick: draft.tick,
        cursor: draft.cursor,
        participantId: submission.participantId,
        submissionId: submission.submissionId,
        command: structuredClone(submission.command),
        canonicalCommand,
        ...(submission.clientTime === undefined ? {} : { clientTime: submission.clientTime }),
        ...(submission.prevChainHash === undefined
          ? {}
          : { prevChainHash: submission.prevChainHash }),
        ...(submission.sig === undefined ? {} : { sig: submission.sig }),
      }], deltas, receipt);
    } catch (error) {
      this.discardDraft(draft);
      throw error;
    }
  }

  prepareInterest(submission: InterestSubmission): Prepared<InterestReceipt, TView> {
    if (this.options.interest === undefined) {
      throw new SessionConflictError('session has no interest policy');
    }
    if (!isObjectRecord(submission)) throw new TypeError('interest submission must be an object');
    if (submission.protocol !== PROTOCOL_ID || submission.protocolVersion !== PROTOCOL_VERSION) {
      throw new IntentCollectionError('invalid_protocol', `expected ${PROTOCOL_ID} ${PROTOCOL_VERSION}`);
    }
    if (submission.sessionId !== this.options.sessionId) {
      throw new IntentCollectionError('wrong_session', 'submission session does not match endpoint');
    }
    if (!this.options.seats.includes(submission.participantId)) {
      throw new IntentCollectionError('unknown_participant', 'interest names an unknown seat');
    }
    if (!isParticipantId(submission.scopeId)) {
      throw new IntentCollectionError(
        'invalid_submission',
        'scopeId must match the portable seat-id pattern',
      );
    }
    if (typeof submission.submissionId !== 'string' || !submission.submissionId.trim()) {
      throw new IntentCollectionError('invalid_submission', 'submissionId is required');
    }
    if (submission.revision !== this.live.cursor || submission.tickId !== this.live.window.tickId) {
      throw new IntentCollectionError('stale_tick', 'interest cursor does not match the open window');
    }
    let canonicalCommand: string;
    try {
      canonicalCommand = canonicalJson({
        kind: 'interest',
        scopeId: submission.scopeId,
        declaration: submission.declaration,
      });
    } catch (error) {
      throw new IntentCollectionError(
        'invalid_submission',
        error instanceof Error ? error.message : 'interest declaration must be JSON',
      );
    }
    const key = receiptKey(submission.participantId, submission.submissionId);
    const prior = this.historicalInterestCommands.get(key)
      ?? this.historyLookup?.interestCommand(
        submission.participantId,
        submission.submissionId,
      );
    const receipt: InterestReceipt = {
      status: prior === undefined ? 'accepted' : 'duplicate',
      participantId: submission.participantId,
      submissionId: submission.submissionId,
      scopeId: submission.scopeId,
      cursor: this.live.cursor,
      tick: this.live.tick,
    };
    if (prior !== undefined) {
      if (prior !== canonicalCommand) {
        throw new SessionConflictError('interest submission id was reused with different content');
      }
      const draft = this.forkLive();
      try {
        return this.makePrepared(draft, [], [], receipt, true);
      } catch (error) {
        this.discardDraft(draft);
        throw error;
      }
    }
    if (this.historicalSubmissionKeys.has(key)
      || this.historyLookup?.gameplaySubmission(
        submission.participantId,
        submission.submissionId,
      )) {
      throw new SessionConflictError('submission id was already used by a gameplay command');
    }
    if (this.header.signaturePolicy !== undefined) {
      if (submission.clientTime === undefined
        || submission.prevChainHash === undefined
        || submission.sig === undefined) {
        throw new IntentCollectionError(
          'invalid_submission',
          'interest changes require a tier-2 signature in signed sessions',
        );
      }
      if (!Number.isSafeInteger(submission.clientTime) || submission.clientTime < 0) {
        throw new IntentCollectionError(
          'invalid_submission',
          'clientTime must be a non-negative safe integer',
        );
      }
      try {
        signatureBytesFromBase64(submission.prevChainHash, 'prevChainHash', 32);
        signatureBytesFromBase64(submission.sig, 'sig', 64);
      } catch (error) {
        throw new IntentCollectionError(
          'invalid_submission',
          error instanceof Error ? error.message : String(error),
        );
      }
    }
    const existingScope = this.live.interestScopes.get(
      interestScopeKey(submission.participantId, submission.scopeId),
    );
    if (existingScope === undefined) {
      const count = [...this.live.interestScopes.values()].filter(
        (scope) => scope.participantId === submission.participantId,
      ).length;
      if (count >= (this.options.interest.maxScopesPerSeat ?? 8)) {
        throw new SessionConflictError('interest scope limit reached for seat');
      }
    }
    const fullView = this.live.views.get(submission.participantId)!;
    const nextScope = this.scopedView(fullView, {
      participantId: submission.participantId,
      scopeId: submission.scopeId,
      declaration: submission.declaration,
    }, this.live.cursor, this.live.tick);
    const draft = this.forkLive();
    try {
      draft.interestScopes.set(
        interestScopeKey(submission.participantId, submission.scopeId),
        {
          participantId: submission.participantId,
          scopeId: submission.scopeId,
          declared: true,
          declaration: structuredClone(submission.declaration),
          view: nextScope.view,
          canonical: nextScope.canonical,
          patchBackoffRemaining: 0,
          patchBackoffWindow: this.observationCodec.patchBackoffTicks,
        },
      );
      const delta: ObservationDelta<TView> = {
        seat: submission.participantId,
        scopeId: submission.scopeId,
        interest: { declaration: structuredClone(submission.declaration) },
        transitionRevision: draft.transitionRevision + 1,
        viewRevision: draft.viewRevisions.get(submission.participantId)!,
        tick: draft.tick,
        codec: 'v2',
        origin: 'interest',
        acknowledgements: [],
        rejections: [],
        body: { kind: 'snapshot', view: structuredClone(nextScope.view) },
        viewDigest: fnv1a(nextScope.canonical),
      };
      return this.makePrepared(draft, [{
        kind: 'interest',
        tick: draft.tick,
        cursor: draft.cursor,
        participantId: submission.participantId,
        submissionId: submission.submissionId,
        scopeId: submission.scopeId,
        declaration: structuredClone(submission.declaration),
        canonicalCommand,
        ...(submission.clientTime === undefined ? {} : { clientTime: submission.clientTime }),
        ...(submission.prevChainHash === undefined
          ? {}
          : { prevChainHash: submission.prevChainHash }),
        ...(submission.sig === undefined ? {} : { sig: submission.sig }),
      }], [delta], receipt);
    } catch (error) {
      this.discardDraft(draft);
      throw error;
    }
  }

  prepareSeatSignature(input: SeatSignatureInput): Prepared<void, TView> {
    if (this.header.signaturePolicy === undefined) {
      throw new SessionConflictError('session has no RFC-010 signature policy');
    }
    if (!isObjectRecord(input)) throw new TypeError('seat signature must be an object');
    if (!this.options.seats.includes(input.participantId)) {
      throw new SessionConflictError('seat signature names an unknown participant');
    }
    if (!Number.isSafeInteger(input.tick) || input.tick !== this.live.tick) {
      throw new SessionConflictError('seat signature tick must equal the current session tick');
    }
    if (!Number.isSafeInteger(input.clientTime) || input.clientTime < 0) {
      throw new TypeError('seat signature clientTime must be a non-negative safe integer');
    }
    signatureBytesFromBase64(input.prevChainHash, 'prevChainHash', 32);
    signatureBytesFromBase64(input.sig, 'sig', 64);
    const draft = this.forkLive();
    try {
      return this.makePrepared(draft, [{
        kind: 'seat-signature',
        tick: input.tick,
        participantId: input.participantId,
        clientTime: input.clientTime,
        prevChainHash: input.prevChainHash,
        sig: input.sig,
      }], [], undefined);
    } catch (error) {
      this.discardDraft(draft);
      throw error;
    }
  }

  commit(prepared: Prepared<unknown, TView>): void {
    const state = this.preparedState(prepared);
    if (prepared.baseTransitionRevision !== this.live.transitionRevision) {
      state.completion = 'aborted';
      for (const draft of state.drafts) this.isolation.discard?.(draft);
      throw new PreparedTransitionError(
        'stale',
        `prepared base revision ${prepared.baseTransitionRevision} `
        + `does not match live revision ${this.live.transitionRevision}`,
      );
    }
    if (state.noop) {
      state.completion = 'committed';
      for (const draft of state.drafts) this.isolation.discard?.(draft);
      return;
    }
    const previous = this.live.reducerState;
    this.live = state.next;
    for (const event of prepared.events) {
      if (event.kind === 'intent-accepted' || event.kind === 'interest') {
        this.historicalSubmissionKeys.add(
          receiptKey(event.participantId, event.submissionId),
        );
        if (event.kind === 'interest') {
          this.historicalInterestCommands.set(
            receiptKey(event.participantId, event.submissionId),
            event.canonicalCommand,
          );
        }
      }
    }
    state.completion = 'committed';
    for (const draft of state.drafts) {
      if (draft !== state.next.reducerState) this.isolation.discard?.(draft);
    }
    this.isolation.retire?.(previous);
  }

  abort(prepared: Prepared<unknown, TView>): void {
    const state = this.preparedState(prepared, true);
    if (state.completion === 'aborted') return;
    state.completion = 'aborted';
    for (const draft of state.drafts) this.isolation.discard?.(draft);
  }

  observe(seat: string, scopeId = seat): TView {
    const scope = this.live.interestScopes.get(interestScopeKey(seat, scopeId));
    if (scope === undefined) throw new RangeError(`unknown interest scope ${seat}/${scopeId}`);
    return structuredClone(scope.view);
  }

  observeAll(): Readonly<Record<string, TView>> {
    return Object.freeze(Object.fromEntries(
      this.options.seats.map((seat) => [seat, this.observe(seat)]),
    ));
  }

  awaitingSeats(): readonly string[] {
    return Object.freeze(this.live.window.participants.filter(
      (seat) => !Object.hasOwn(this.live.window.intents, seat),
    ));
  }

  cursor(): number {
    return this.live.cursor;
  }

  tick(): number {
    return this.live.tick;
  }

  nextDeadline(): number | undefined {
    if (this.tickTimeoutPolicy === undefined
      || this.live.window.participants.every(
        (seat) => Object.hasOwn(this.live.window.intents, seat),
      )) {
      return undefined;
    }
    return this.live.tick + this.tickTimeoutPolicy.windowTicks;
  }

  viewRevision(seat: string): number {
    const revision = this.live.viewRevisions.get(seat);
    if (revision === undefined) throw new RangeError(`unknown seat ${seat}`);
    return revision;
  }

  snapshot(seat: string): ObservationDelta<TView>;
  snapshot(seat: string, afterTransitionRevision: undefined, scopeId?: string):
    ObservationDelta<TView>;
  snapshot(
    seat: string,
    afterTransitionRevision: number,
    scopeId?: string,
  ): SnapshotResult<TView>;
  snapshot(
    seat: string,
    afterTransitionRevision?: number,
    scopeId = seat,
  ): SnapshotResult<TView> {
    const requested = afterTransitionRevision ?? this.compactedRetentionFloor;
    if (!Number.isSafeInteger(requested)
      || requested < 0
      || requested > this.live.transitionRevision) {
      throw new RangeError('afterTransitionRevision must identify committed session history');
    }
    if (requested < this.compactedRetentionFloor) {
      return {
        status: 'resync_required',
        requestedTransitionRevision: requested,
        retentionFloor: this.compactedRetentionFloor,
        currentTransitionRevision: this.live.transitionRevision,
      };
    }
    const scope = this.live.interestScopes.get(interestScopeKey(seat, scopeId));
    if (scope === undefined) throw new RangeError(`unknown interest scope ${seat}/${scopeId}`);
    const view = structuredClone(scope.view);
    return {
      seat,
      scopeId,
      ...(scope.declared
        ? { interest: { declaration: structuredClone(scope.declaration) } }
        : {}),
      transitionRevision: this.live.transitionRevision,
      viewRevision: this.viewRevision(seat),
      ...(this.live.observationRevisions === undefined ? {} : {
        observationRevision: this.live.observationRevisions.get(interestScopeKey(seat, scopeId)) ?? 0,
      }),
      tick: this.live.tick,
      codec: 'v2',
      origin: 'snapshot',
      acknowledgements: [],
      rejections: this.rejectionNoticesSince(seat, requested),
      body: { kind: 'snapshot', view },
      viewDigest: viewDigest(view),
    };
  }

  checkpoint(): KernelCheckpoint<TLevel, TCommand> {
    let reducerState: JsonValue;
    try {
      reducerState = this.checkpointCodec.encode(this.live.reducerState);
      assertJsonValue(reducerState, 'checkpoint reducerState');
    } catch (error) {
      throw new TypeError(
        `checkpoint codec could not encode reducer state: `
        + `${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const withoutIntegrity: Omit<
      KernelCheckpoint<TLevel, TCommand>,
      'integrityDigest'
    > = {
      format: 'gaos.kernel-checkpoint',
      formatVersion: '1.0',
      header: structuredClone(this.header),
      codec: {
        id: this.checkpointCodec.id,
        version: this.checkpointCodec.version,
      },
      watermark: {
        transitionRevision: this.live.transitionRevision,
        cursor: this.live.cursor,
        tick: this.live.tick,
        lastCheckpointTick: this.live.lastCheckpointTick,
      },
      reducerState: structuredClone(reducerState),
      window: structuredClone(this.live.window),
      protocol: {
        receipts: sortedEntries(this.live.receipts).map(([key, receipt]) => ({
          key,
          ...structuredClone(receipt),
        })),
        expiredReceiptKeys: [...this.live.expiredReceiptKeys]
          .sort(compareUnicodeCodePoints),
        views: sortedEntries(this.live.views).map(([seat, view]) => ({
          seat,
          view: structuredClone(view),
          canonical: this.live.viewCanonical.get(seat)!,
          revision: this.live.viewRevisions.get(seat)!,
        })),
        commitments: sortedEntries(this.live.commitments).map(([key, value]) => ({
          key,
          value: structuredClone(value),
        })),
        nextCommitmentIds: sortedEntries(this.live.nextCommitmentIds),
        seenSalts: sortedEntries(this.live.seenSalts),
        interests: sortedEntries(this.live.interestScopes).map(([key, scope]) => ({
          key,
          participantId: scope.participantId,
          scopeId: scope.scopeId,
          declared: scope.declared,
          declaration: structuredClone(scope.declaration),
          view: structuredClone(scope.view),
          canonical: scope.canonical,
          patchBackoffRemaining: scope.patchBackoffRemaining,
          patchBackoffWindow: scope.patchBackoffWindow,
        })),
        ...(this.live.observationRevisions === undefined ? {} : {
          observationRevisions: sortedEntries(this.live.observationRevisions),
        }),
        controls: sortedEntries(this.live.controls).map(([key, control]) => ({
          key,
          canonicalControl: control.canonicalControl,
          receipt: structuredClone(control.receipt),
        })),
        ...(this.header.hostControl === undefined ? {} : {
          hostControls: sortedEntries(this.live.hostControls).map(([key, control]) => ({
            key, canonicalControl: control.canonicalControl, receipt: structuredClone(control.receipt),
          })),
        }),
        intentActions: sortedEntries(this.live.intentActions).map(([key, action]) => [
          key,
          structuredClone(action),
        ]),
        rejections: structuredClone(this.live.rejectionHistory),
        historicalSubmissionKeys: [...this.historicalSubmissionKeys]
          .sort(compareUnicodeCodePoints),
        historicalInterestCommands: sortedEntries(this.historicalInterestCommands),
      },
      retentionFloor: this.compactedRetentionFloor,
      stateDigest: this.digestState(this.live),
    };
    return deepFreeze(
      {
        ...withoutIntegrity,
        integrityDigest: checkpointIntegrityDigest(
          withoutIntegrity as Omit<KernelCheckpoint, 'integrityDigest'>,
        ),
      },
      this.limits.maxCheckpointObjects,
      'checkpoint',
    );
  }

  compact(
    checkpoint: KernelCheckpoint<TLevel, TCommand>,
    confirmation: CompactionConfirmation,
  ): void {
    if (!isObjectRecord(confirmation)
      || confirmation.checkpointDurablyCommitted !== true
      || confirmation.historyDurablyCommitted !== true) {
      throw new TypeError(
        'compaction requires durable checkpoint and permanent-history confirmation',
      );
    }
    const current = this.checkpoint();
    if (checkpoint.integrityDigest !== current.integrityDigest
      || confirmation.checkpointDigest !== current.integrityDigest) {
      throw new SessionConflictError('compaction checkpoint does not match current kernel state');
    }
    if (this.historyLookup === undefined) {
      throw new TypeError('compaction requires a host-backed historyLookup');
    }
    if (this.live.controls.size > 0
      && this.historyLookup.controlTransition === undefined) {
      throw new TypeError(
        'compaction after control transitions requires historyLookup.controlTransition',
      );
    }
    if (this.live.hostControls.size > 0 && this.historyLookup.hostControlTransition === undefined) {
      throw new TypeError('compaction after host controls requires historyLookup.hostControlTransition');
    }
    this.live.events = [];
    this.live.rejectionHistory = [];
    this.live.expiredReceiptKeys.clear();
    this.historicalSubmissionKeys.clear();
    this.historicalInterestCommands.clear();
    this.live.controls.clear();
    this.live.hostControls.clear();
    this.live.seenSalts.clear();
    for (const [key, commitment] of this.live.commitments) {
      if (commitment.revealed) this.live.commitments.delete(key);
    }
    this.compactedRetentionFloor = this.live.transitionRevision;
  }

  retentionFloor(): number {
    return this.compactedRetentionFloor;
  }

  sessionHeader(): SessionHeader<TLevel> {
    return structuredClone(this.header);
  }

  liveTranscript(): SessionTranscript<TLevel> {
    return {
      header: structuredClone(this.header),
      events: structuredClone(this.live.events),
    };
  }

  private digestState(state: KernelState<TState, TCommand, TView>): number {
    const views = [...state.viewCanonical]
      .sort(([left], [right]) => compareUnicodeCodePoints(left, right))
      .map(([seat, canonicalView]) => `${canonicalJson(seat)}:${canonicalView}`)
      .join(',');
    return fnv1a(
      `{"cursor":${state.cursor},"tick":${state.tick},"views":{${views}}}`,
    );
  }

  digest(): number {
    return this.digestState(this.live);
  }

  private restoreCheckpoint(checkpoint: KernelCheckpoint<TLevel, TCommand>): void {
    if (!isObjectRecord(checkpoint)
      || checkpoint.format !== 'gaos.kernel-checkpoint'
      || checkpoint.formatVersion !== '1.0') {
      throw new TypeError('checkpoint must be a gaos.kernel-checkpoint v1.0 object');
    }
    if (canonicalJson(checkpoint.header as unknown as JsonValue)
      !== canonicalJson(this.header as unknown as JsonValue)) {
      throw new TypeError('checkpoint header does not match kernel options');
    }
    if (checkpoint.codec?.id !== this.checkpointCodec.id
      || checkpoint.codec?.version !== this.checkpointCodec.version) {
      throw new TypeError('checkpoint codec does not match kernel options');
    }
    const { integrityDigest, ...withoutIntegrity } = checkpoint;
    if (!/^[0-9a-f]{64}$/.test(integrityDigest)
      || checkpointIntegrityDigest(
        withoutIntegrity as Omit<KernelCheckpoint, 'integrityDigest'>,
      ) !== integrityDigest) {
      throw new TypeError('checkpoint integrity digest mismatch');
    }
    const watermark = checkpoint.watermark;
    if (!isObjectRecord(watermark)
      || !Number.isSafeInteger(watermark.transitionRevision)
      || watermark.transitionRevision < 0
      || !Number.isSafeInteger(watermark.cursor)
      || watermark.cursor < 0
      || !Number.isSafeInteger(watermark.tick)
      || watermark.tick < 0
      || !Number.isSafeInteger(watermark.lastCheckpointTick)
      || watermark.lastCheckpointTick < 0
      || watermark.lastCheckpointTick > watermark.tick
      || !Number.isSafeInteger(checkpoint.retentionFloor)
      || checkpoint.retentionFloor < 0
      || checkpoint.retentionFloor > watermark.transitionRevision) {
      throw new TypeError('checkpoint watermarks are invalid');
    }
    if (checkpoint.window.sessionId !== this.options.sessionId
      || checkpoint.window.revision !== watermark.cursor
      || checkpoint.window.tickId !== makeTickId(this.options.sessionId, watermark.cursor)) {
      throw new TypeError('checkpoint intent window does not match its watermark');
    }
    const protocol = checkpoint.protocol;
    if (!isObjectRecord(protocol)
      || !Array.isArray(protocol.receipts)
      || !Array.isArray(protocol.expiredReceiptKeys)
      || !Array.isArray(protocol.views)
      || !Array.isArray(protocol.commitments)
      || !Array.isArray(protocol.nextCommitmentIds)
      || !Array.isArray(protocol.seenSalts)
      || !Array.isArray(protocol.interests)
      || (protocol.controls !== undefined && !Array.isArray(protocol.controls))
      || (protocol.hostControls !== undefined && (!Array.isArray(protocol.hostControls) || this.header.hostControl === undefined))
      || (protocol.intentActions !== undefined && !Array.isArray(protocol.intentActions))
      || !Array.isArray(protocol.rejections)
      || !Array.isArray(protocol.historicalSubmissionKeys)
      || !Array.isArray(protocol.historicalInterestCommands)) {
      throw new TypeError('checkpoint protocol payload is invalid');
    }
    for (const control of [...(protocol.controls ?? []), ...(protocol.hostControls ?? [])]) {
      const receipt = control?.receipt;
      let canonical = '';
      try {
        canonical = canonicalJson(JSON.parse(control.canonicalControl));
      } catch {
        // Report one stable checkpoint error below.
      }
      if (!isObjectRecord(control)
        || typeof control.key !== 'string'
        || typeof control.canonicalControl !== 'string'
        || canonical !== control.canonicalControl
        || !isObjectRecord(receipt)
        || receipt.status !== 'accepted'
        || ('actorId' in receipt
          ? typeof receipt.actorId !== 'string' || !receipt.actorId.trim() || this.header.hostControl === undefined
          : !this.options.seats.includes(receipt.participantId))
        || typeof receipt.controlId !== 'string'
        || !receipt.controlId
        || control.key !== ('actorId' in receipt
          ? hostControlKey(receipt.actorId as string, receipt.controlId)
          : receiptKey(receipt.participantId, receipt.controlId))
        || !Number.isSafeInteger(receipt.transitionRevision)
        || receipt.transitionRevision < 1
        || receipt.transitionRevision > watermark.transitionRevision
        || !Number.isSafeInteger(receipt.cursor)
        || receipt.cursor < 0
        || receipt.cursor > watermark.cursor
        || !Number.isSafeInteger(receipt.tick)
        || receipt.tick < 0
        || receipt.tick > watermark.tick) {
        throw new TypeError('checkpoint control-transition history is invalid');
      }
    }
    let previousRejectionRevision = checkpoint.retentionFloor;
    for (const rejection of protocol.rejections) {
      if (!isObjectRecord(rejection)
        || !Number.isSafeInteger(rejection.transitionRevision)
        || rejection.transitionRevision <= checkpoint.retentionFloor
        || rejection.transitionRevision > watermark.transitionRevision
        || rejection.transitionRevision < previousRejectionRevision
        || !Number.isSafeInteger(rejection.tick)
        || rejection.tick < 0
        || typeof rejection.participantId !== 'string'
        || !this.options.seats.includes(rejection.participantId)
        || typeof rejection.submissionId !== 'string'
        || !rejection.submissionId
        || rejection.code !== 'commit_mismatch') {
        throw new TypeError('checkpoint rejection history is invalid');
      }
      previousRejectionRevision = rejection.transitionRevision;
    }
    let reducerState: TState;
    try {
      reducerState = this.checkpointCodec.decode(structuredClone(checkpoint.reducerState));
      const probe = this.isolation.fork(reducerState);
      this.isolation.discard?.(probe);
    } catch (error) {
      throw new TypeError(
        `checkpoint codec could not restore reducer state: `
        + `${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const receipts = new Map(protocol.receipts.map((receipt) => [
      receipt.key,
      {
        canonicalCommand: receipt.canonicalCommand,
        tickId: receipt.tickId,
        receipt: structuredClone(receipt.receipt),
        cursor: receipt.cursor,
      },
    ]));
    const views = new Map(protocol.views.map(({ seat, view }) => [
      seat,
      structuredClone(view) as TView,
    ]));
    const viewCanonical = new Map(protocol.views.map(({ seat, canonical }) => [
      seat,
      canonical,
    ]));
    const viewRevisions = new Map(protocol.views.map(({ seat, revision }) => [
      seat,
      revision,
    ]));
    if (views.size !== this.options.seats.length
      || this.options.seats.some((seat) => !views.has(seat))) {
      throw new TypeError('checkpoint views must name every session seat exactly once');
    }
    for (const seat of this.options.seats) {
      if (canonicalSessionView(views.get(seat)!)
        !== viewCanonical.get(seat)) {
        throw new TypeError(`checkpoint view canonical form mismatch for seat ${seat}`);
      }
    }
    const commitments = new Map(protocol.commitments.map(({ key, value }) => [
      key,
      structuredClone(value),
    ]));
    const nextCommitmentIds = new Map(protocol.nextCommitmentIds);
    const seenSalts = new Map(protocol.seenSalts);
    const interestScopes = new Map(protocol.interests.map((scope) => [
      scope.key,
      {
        participantId: scope.participantId,
        scopeId: scope.scopeId,
        declared: scope.declared,
        declaration: structuredClone(scope.declaration),
        view: structuredClone(scope.view) as TView,
        canonical: scope.canonical,
        patchBackoffRemaining: scope.patchBackoffRemaining,
        patchBackoffWindow: scope.patchBackoffWindow,
      },
    ]));
    const controls = new Map((protocol.controls ?? []).map((control) => [
      control.key,
      {
        canonicalControl: control.canonicalControl,
        receipt: structuredClone(control.receipt),
      },
    ]));
    if ((protocol.controls ?? []).some((control) => 'actorId' in control.receipt)
      || (protocol.hostControls ?? []).some((control) => !('actorId' in control.receipt))) {
      throw new TypeError('checkpoint control identity is in the wrong namespace');
    }
    const hostControls = new Map((protocol.hostControls ?? []).map((control) => [
      control.key, { canonicalControl: control.canonicalControl, receipt: structuredClone(control.receipt) },
    ]));
    if (hostControls.size !== (protocol.hostControls ?? []).length) throw new TypeError('checkpoint repeats a host control identity');
    const observationRevisions = protocol.observationRevisions === undefined
      ? undefined : new Map(protocol.observationRevisions);
    if (observationRevisions !== undefined
      && (observationRevisions.size !== protocol.observationRevisions!.length
        || [...observationRevisions].some(([key, revision]) => (
          !interestScopes.has(key) || !Number.isSafeInteger(revision) || revision < 0
        )))) {
      throw new TypeError('checkpoint observation counters are invalid');
    }
    const intentActions = new Map(
      (protocol.intentActions ?? []).map(([key, action]) => [
        key,
        structuredClone(action),
      ]),
    );
    this.live = {
      reducerState,
      window: structuredClone(checkpoint.window),
      transitionRevision: watermark.transitionRevision,
      cursor: watermark.cursor,
      tick: watermark.tick,
      lastCheckpointTick: watermark.lastCheckpointTick,
      events: [],
      rejectionHistory: structuredClone(protocol.rejections),
      observationRevisions,
      receipts,
      expiredReceiptKeys: new Set(protocol.expiredReceiptKeys),
      views,
      viewCanonical,
      viewRevisions,
      commitments,
      nextCommitmentIds,
      seenSalts,
      interestScopes,
      controls,
      hostControls,
      intentActions,
    };
    this.historicalSubmissionKeys.clear();
    for (const key of protocol.historicalSubmissionKeys) {
      this.historicalSubmissionKeys.add(key);
    }
    this.historicalInterestCommands.clear();
    for (const [key, command] of protocol.historicalInterestCommands) {
      this.historicalInterestCommands.set(key, command);
    }
    this.compactedRetentionFloor = checkpoint.retentionFloor;
    if (this.digestState(this.live) !== checkpoint.stateDigest) {
      throw new TypeError('checkpoint final state digest mismatch');
    }
    const restoredView = this.sessionView(this.live.reducerState);
    this.validatedParticipantsForView(restoredView);
  }

  private rehydrate(transcript: SessionTranscript<TLevel>): void {
    if (!isObjectRecord(transcript)) {
      throw new TypeError('transcript must be an object');
    }
    if (canonicalJson(transcript.header) !== canonicalJson(this.header)) {
      throw new TypeError('transcript header does not match kernel options');
    }
    const events = [...transcript.events];
    validateTimeoutAudit(transcript.header, events);
    let previousTransitionRevision = 0;
    for (const event of events) {
      if (event.hostTime !== undefined
        && (!Number.isSafeInteger(event.hostTime) || event.hostTime < 0)) {
        throw new TypeError(
          'session event hostTime must be non-negative UTC epoch milliseconds',
        );
      }
      if (event.transitionRevision < previousTransitionRevision) {
        throw new TypeError('transcript transition revisions must be monotonic');
      }
      previousTransitionRevision = event.transitionRevision;
      if (event.kind === 'intent-accepted') {
        this.historicalSubmissionKeys.add(
          receiptKey(event.participantId, event.submissionId),
        );
        const submission: CommandSubmission<TCommand> = {
          protocol: PROTOCOL_ID,
          protocolVersion: PROTOCOL_VERSION,
          sessionId: this.options.sessionId,
          tickId: this.live.window.tickId,
          revision: this.live.window.revision,
          participantId: event.participantId,
          submissionId: event.submissionId,
          command: structuredClone(event.command as TCommand),
          ...(event.clientTime === undefined ? {} : { clientTime: event.clientTime }),
          ...(event.prevChainHash === undefined
            ? {}
            : { prevChainHash: event.prevChainHash }),
          ...(event.sig === undefined ? {} : { sig: event.sig }),
        };
        const collected = collectIntent(this.live.window, submission);
        this.live.window = collected.window;
        const submittedParticipants = this.live.window.participants.filter(
          (seat) => Object.hasOwn(this.live.window.intents, seat),
        );
        const awaitingParticipants = this.live.window.participants.filter(
          (seat) => !Object.hasOwn(this.live.window.intents, seat),
        );
        const receipt: IngestReceipt = {
          status: 'accepted',
          participantId: event.participantId,
          submissionId: event.submissionId,
          cursor: event.revision,
          tick: event.tick,
          submittedParticipants,
          awaitingParticipants,
          resolved: event.revision < this.live.cursor,
        };
        this.live.receipts.set(receiptKey(event.participantId, event.submissionId), {
          canonicalCommand: event.canonicalCommand,
          tickId: submission.tickId,
          receipt: { ...receipt, effect: 'intent' },
          cursor: event.revision,
        });
        const context: CommandContext = {
          sessionId: this.options.sessionId,
          participantId: event.participantId,
          submissionId: event.submissionId,
          cursor: event.revision,
          tick: event.tick,
        };
        let action: SubmittedAction;
        if (this.options.classifyCommand !== undefined) {
          const classificationState = this.isolation.fork(this.live.reducerState);
          try {
            const effect = this.options.classifyCommand(
              classificationState,
              structuredClone(event.command as TCommand),
              context,
            );
            if (effect.kind !== 'intent') {
              throw new TypeError(
                'recorded intent no longer classifies as an intent',
              );
            }
            action = actionCopy(effect.action);
          } finally {
            this.isolation.discard?.(classificationState);
          }
        } else {
          action = actionCopy(this.options.commandToAction!(
            structuredClone(event.command as TCommand),
            context,
          ));
        }
        if (event.action !== undefined
          && canonicalJson(event.action as unknown as JsonValue)
            !== canonicalJson(action as unknown as JsonValue)) {
          throw new TypeError('intent event action contradicts its canonical command');
        }
        this.live.intentActions.set(
          receiptKey(event.participantId, event.submissionId),
          action,
        );
      } else if (event.kind === 'interaction') {
        if (this.options.classifyCommand === undefined) {
          throw new TypeError(
            'transcript contains an interaction but options have no command classifier',
          );
        }
        if (!this.options.seats.includes(event.participantId)
          || event.cursor !== this.live.cursor
          || event.tick !== this.live.tick
          || canonicalJson(event.command) !== event.canonicalCommand) {
          throw new TypeError('transcript contains an invalid interaction');
        }
        const key = receiptKey(event.participantId, event.submissionId);
        if (this.historicalSubmissionKeys.has(key) || this.live.receipts.has(key)) {
          throw new TypeError('transcript reuses a command submission id');
        }
        const effect = this.options.classifyCommand(
          this.live.reducerState,
          structuredClone(event.command as TCommand),
          {
            sessionId: this.options.sessionId,
            participantId: event.participantId,
            submissionId: event.submissionId,
            cursor: event.cursor,
            tick: event.tick,
          },
        );
        if (effect.kind !== 'interaction') {
          throw new TypeError('recorded interaction no longer classifies as an interaction');
        }
        this.live.reducerState = effect.state;
        const fullView = this.sessionView(this.live.reducerState);
        const participants = this.validatedParticipantsForView(fullView);
        if (canonicalJson(participants) !== canonicalJson(this.live.window.participants)) {
          throw new TypeError('interaction changed the open-window participant set');
        }
        for (const seat of this.options.seats) {
          const seatView = this.viewFor(this.live.reducerState, seat);
          this.live.views.set(seat, seatView);
          this.live.viewCanonical.set(seat, canonicalSessionView(seatView));
          this.live.viewRevisions.set(
            seat,
            (this.live.viewRevisions.get(seat) ?? 0) + 1,
          );
          for (const scope of this.live.interestScopes.values()) {
            if (scope.participantId !== seat) continue;
            const scoped = this.scopedView(
              seatView,
              scope,
              this.live.cursor,
              this.live.tick,
            );
            scope.view = scoped.view;
            scope.canonical = scoped.canonical;
          }
        }
        this.historicalSubmissionKeys.add(key);
        this.live.receipts.set(key, {
          canonicalCommand: event.canonicalCommand,
          tickId: makeTickId(this.options.sessionId, event.cursor),
          receipt: {
            status: 'accepted',
            effect: 'interaction',
            participantId: event.participantId,
            submissionId: event.submissionId,
            transitionRevision: event.transitionRevision,
            cursor: event.cursor,
            tick: event.tick,
          },
          cursor: event.cursor,
        });
      } else if (event.kind === 'interest') {
        if (this.options.interest === undefined) {
          throw new TypeError('transcript contains interest but options have no interest policy');
        }
        if (!this.options.seats.includes(event.participantId)
          || !isParticipantId(event.scopeId)
          || !Number.isSafeInteger(event.cursor)
          || event.cursor !== this.live.cursor) {
          throw new TypeError('transcript contains an invalid interest event');
        }
        const expectedCanonical = canonicalJson({
          kind: 'interest',
          scopeId: event.scopeId,
          declaration: event.declaration,
        });
        if (event.canonicalCommand !== expectedCanonical) {
          throw new TypeError('interest canonicalCommand does not match its declaration');
        }
        const key = receiptKey(event.participantId, event.submissionId);
        if (this.historicalSubmissionKeys.has(key)) {
          throw new TypeError('transcript reuses an interest submission id');
        }
        this.historicalSubmissionKeys.add(key);
        this.historicalInterestCommands.set(key, expectedCanonical);
        const scoped = this.scopedView(
          this.live.views.get(event.participantId)!,
          event,
          this.live.cursor,
          this.live.tick,
        );
        this.live.interestScopes.set(
          interestScopeKey(event.participantId, event.scopeId),
          {
            participantId: event.participantId,
            scopeId: event.scopeId,
            declared: true,
            declaration: structuredClone(event.declaration),
            view: scoped.view,
            canonical: scoped.canonical,
            patchBackoffRemaining: 0,
            patchBackoffWindow: this.observationCodec.patchBackoffTicks,
          },
        );
      } else if (event.kind === 'control-transition' || event.kind === 'host-control-transition') {
        if (event.kind === 'host-control-transition'
          ? this.options.applyHostControlTransition === undefined || this.header.hostControl === undefined
          : this.options.applyControlTransition === undefined) {
          throw new TypeError(
            'transcript contains a control transition but options have no control reducer',
          );
        }
        if ((event.kind === 'host-control-transition'
          ? typeof event.actorId !== 'string' || !event.actorId.trim()
          : !this.options.seats.includes(event.participantId))
          || typeof event.controlId !== 'string'
          || !event.controlId
          || event.cursor !== this.live.cursor
          || event.tick !== this.live.tick
          || canonicalJson(event.control) !== event.canonicalControl) {
          throw new TypeError('transcript contains an invalid control transition');
        }
        const key = event.kind === 'host-control-transition'
          ? hostControlKey(event.actorId, event.controlId)
          : receiptKey(event.participantId, event.controlId);
        if ((event.kind === 'host-control-transition' ? this.live.hostControls : this.live.controls).has(key)) {
          throw new TypeError('transcript reuses a control transition id');
        }
        if (this.sessionView(this.live.reducerState).status !== 'playing') {
          throw new TypeError('transcript contains a control transition after terminal state');
        }
        const context = { sessionId: this.options.sessionId, controlId: event.controlId, cursor: event.cursor, tick: event.tick };
        this.live.reducerState = event.kind === 'host-control-transition'
          ? this.options.applyHostControlTransition!(this.live.reducerState, structuredClone(event.control), { ...context, actorId: event.actorId })
          : this.options.applyControlTransition!(this.live.reducerState, structuredClone(event.control), { ...context, participantId: event.participantId });
        const fullView = this.sessionView(this.live.reducerState);
        this.validatedParticipantsForView(fullView);
        if ((event.kind === 'host-control-transition' && event.result === undefined)
          || (event.result !== undefined && canonicalJson(event.result) !== canonicalJson(this.controlReplayResult(this.live.reducerState)))) {
          throw new TypeError('control transition result does not match recovered state');
        }
        for (const seat of this.options.seats) {
          const seatView = this.viewFor(this.live.reducerState, seat);
          this.live.views.set(seat, seatView);
          const canonical = canonicalSessionView(seatView);
          this.live.viewCanonical.set(seat, canonical);
          this.live.viewRevisions.set(
            seat,
            (this.live.viewRevisions.get(seat) ?? 0) + 1,
          );
          for (const scope of this.live.interestScopes.values()) {
            if (scope.participantId !== seat) continue;
            const scoped = this.scopedView(
              seatView,
              scope,
              this.live.cursor,
              this.live.tick,
            );
            scope.view = scoped.view;
            scope.canonical = scoped.canonical;
          }
        }
        const receipt = { status: 'accepted' as const, controlId: event.controlId, transitionRevision: event.transitionRevision, cursor: event.cursor, tick: event.tick };
        if (event.kind === 'host-control-transition') this.live.hostControls.set(key, {
          canonicalControl: event.canonicalControl, receipt: { ...receipt, actorId: event.actorId },
        });
        else this.live.controls.set(key, {
          canonicalControl: event.canonicalControl, receipt: { ...receipt, participantId: event.participantId },
        });
      } else if (event.kind === 'resolution') {
        for (const { participantId, action } of event.inputs) {
          if (!participantId) continue;
          if (action.commit) {
            const expected = this.live.nextCommitmentIds.get(participantId) ?? 0;
            if (action.commit.commitmentId !== expected) {
              throw new TypeError(
                `transcript commitmentId ${action.commit.commitmentId} must be ${expected}`,
              );
            }
            this.live.commitments.set(commitmentKey(participantId, expected), {
              envelope: structuredClone(action.commit),
              seat: participantId,
              windowRef: event.tick,
              revealed: false,
            });
            this.live.nextCommitmentIds.set(participantId, expected + 1);
          } else if (action.reveal) {
            const identity = commitmentKey(
              participantId,
              action.reveal.commitmentId,
            );
            this.live.seenSalts.set(
              action.reveal.salt,
              this.live.seenSalts.get(action.reveal.salt) ?? identity,
            );
            const commitment = this.live.commitments.get(
              commitmentKey(participantId, action.reveal.commitmentId),
            );
            if (!commitment || commitment.revealed) {
              throw new TypeError('transcript reveal references an unknown or revealed commitment');
            }
            const actual = createCommitmentHash(
              {
                sessionId: this.options.sessionId,
                seat: participantId,
                commitmentId: commitment.envelope.commitmentId,
                windowRef: commitment.windowRef,
              },
              action.reveal.salt,
              action.reveal.payload,
            );
            if (actual !== commitment.envelope.hash) {
              throw new TypeError('transcript contains an unrecorded commitment mismatch');
            }
            commitment.revealed = true;
          }
        }
        this.live.reducerState = advanceTick(
          this.options.reducer,
          this.live.reducerState,
          event.inputs.map(({ action }) => actionCopy(action)),
        );
        this.live.cursor = event.cursor + 1;
        this.live.tick = event.tick + 1;
        const view = this.sessionView(this.live.reducerState);
        this.live.window = createIntentWindow(
          this.options.sessionId,
          this.live.cursor,
          this.validatedParticipantsForView(view),
        );
        for (const seat of this.options.seats) {
          const seatView = this.viewFor(this.live.reducerState, seat);
          this.live.views.set(seat, seatView);
          const canonical = canonicalSessionView(seatView);
          this.live.viewCanonical.set(seat, canonical);
          this.live.viewRevisions.set(seat, (this.live.viewRevisions.get(seat) ?? 0) + 1);
          for (const scope of this.live.interestScopes.values()) {
            if (scope.participantId !== seat) continue;
            const scoped = this.scopedView(
              seatView,
              scope,
              this.live.cursor,
              this.live.tick,
            );
            scope.view = scoped.view;
            scope.canonical = scoped.canonical;
          }
        }
        this.evictReceipts(this.live);
      } else if (event.kind === 'rejection') {
        this.live.rejectionHistory.push({
          transitionRevision: event.transitionRevision,
          tick: event.tick,
          participantId: event.participantId,
          submissionId: event.submissionId,
          code: event.code,
        });
        const identity = commitmentKey(event.participantId, event.commitmentId);
        this.live.seenSalts.set(
          event.attemptedReveal.salt,
          this.live.seenSalts.get(event.attemptedReveal.salt) ?? identity,
        );
        const intents = { ...this.live.window.intents };
        delete intents[event.participantId];
        this.live.window = { ...this.live.window, intents };
        this.live.receipts.delete(receiptKey(
          event.participantId,
          event.submissionId,
        ));
      } else if (event.kind === 'seat-signature') {
        if (!this.options.seats.includes(event.participantId)
          || !Number.isSafeInteger(event.tick)
          || event.tick < 0
          || !Number.isSafeInteger(event.clientTime)
          || event.clientTime < 0) {
          throw new TypeError('transcript contains an invalid seat-signature event');
        }
        signatureBytesFromBase64(event.prevChainHash, 'prevChainHash', 32);
        signatureBytesFromBase64(event.sig, 'sig', 64);
      } else if (event.kind === 'checkpoint') {
        if (event.tick !== this.live.tick || event.digest !== this.digestState(this.live)) {
          throw new TypeError('transcript checkpoint digest does not match reconstructed state');
        }
        this.live.lastCheckpointTick = event.tick;
      }
      if (event.kind === 'interest') {
        this.advanceObservationRevision(this.live, interestScopeKey(event.participantId, event.scopeId));
      } else if (event.kind === 'resolution' || event.kind === 'rejection'
        || event.kind === 'interaction' || event.kind === 'control-transition' || event.kind === 'host-control-transition') {
        for (const key of this.live.interestScopes.keys()) this.advanceObservationRevision(this.live, key);
      }
      this.live.transitionRevision = Math.max(
        this.live.transitionRevision,
        event.transitionRevision,
      );
      this.live.events.push(structuredClone(event));
    }
  }
}

/** Create a new synchronous, IO-free authoritative session kernel. */
export function createSessionKernel<
  TLevel,
  TState,
  TCommand extends JsonValue,
  TView extends SessionView,
>(
  options: SessionKernelOptions<TLevel, TState, TCommand, TView>,
): SessionKernel<TCommand, TView, TLevel> {
  return new SessionKernelImpl(options);
}

/** Reconstruct a kernel from its durable accepted-intent and resolution log. */
export function rehydrateKernel<
  TLevel,
  TState,
  TCommand extends JsonValue,
  TView extends SessionView,
>(
  options: SessionKernelOptions<TLevel, TState, TCommand, TView>,
  transcript: SessionTranscript<TLevel> | readonly SessionEvent[],
): SessionKernel<TCommand, TView, TLevel> {
  if (!Array.isArray(transcript) && !isObjectRecord(transcript)) {
    throw new TypeError('transcript must be an object or an event array');
  }
  if (Array.isArray(transcript) && transcript.some((event) => event.kind === 'host-control-transition')) {
    throw new TypeError('host controls require a complete transcript with its durable capability header');
  }
  let recovered = transcript as SessionTranscript<TLevel>;
  if (Array.isArray(transcript)) {
    const legacyHeader = sessionHeaderFor(options);
    delete legacyHeader.hostControl;
    recovered = { header: legacyHeader, events: transcript };
  }
  return new SessionKernelImpl(options, recovered);
}

/** Restore live state from a durable checkpoint and its contiguous event tail. */
export function rehydrateKernelFromCheckpoint<
  TLevel,
  TState,
  TCommand extends JsonValue,
  TView extends SessionView,
>(
  options: SessionKernelOptions<TLevel, TState, TCommand, TView>,
  checkpoint: KernelCheckpoint<TLevel, TCommand>,
  tail: readonly SessionEvent[],
): SessionKernel<TCommand, TView, TLevel> {
  if (!Array.isArray(tail)) throw new TypeError('checkpoint tail must be an event array');
  let expectedRevision = checkpoint.watermark.transitionRevision + 1;
  let expectedIndex = 0;
  let seenEvent = false;
  for (const event of tail) {
    if (event.transitionRevision <= checkpoint.watermark.transitionRevision) {
      throw new TypeError('checkpoint tail contains an event at or before its watermark');
    }
    if (!seenEvent && event.transitionRevision !== expectedRevision) {
      throw new TypeError('checkpoint tail transition revisions are not contiguous');
    }
    if (event.transitionRevision === expectedRevision) {
      // Continue the current committed transition.
    } else if (event.transitionRevision === expectedRevision + 1) {
      expectedRevision++;
      expectedIndex = 0;
    } else {
      throw new TypeError('checkpoint tail transition revisions are not contiguous');
    }
    if (event.eventId !== eventId(options.sessionId, expectedRevision, expectedIndex)) {
      throw new TypeError('checkpoint tail event ids are not contiguous');
    }
    expectedIndex++;
    seenEvent = true;
  }
  return new SessionKernelImpl(
    options,
    { header: structuredClone(checkpoint.header), events: tail },
    checkpoint,
  );
}

function replayInput(input: CanonicalInput, perm: readonly number[]): ReplayResolutionInput {
  const action = input.action;
  const canonicalMatch = /^Action ([1-9]\d*)$/.exec(action.id);
  const canonicalIndex = canonicalMatch ? Number(canonicalMatch[1]) - 1 : -1;
  const wireIndex = perm.indexOf(canonicalIndex);
  return {
    wireId: wireIndex < 0 ? action.id : `Action ${wireIndex + 1}`,
    canonicalId: action.id,
    ...(action.payload === undefined ? {} : { payload: structuredClone(action.payload) }),
    ...(action.x === undefined ? {} : { x: action.x }),
    ...(action.y === undefined ? {} : { y: action.y }),
    ...(action.index === undefined ? {} : { index: action.index }),
    ...(action.boardId === undefined ? {} : { boardId: action.boardId }),
    ...(action.zoneId === undefined ? {} : { zoneId: action.zoneId }),
    ...(action.seat === undefined ? {} : { seat: action.seat }),
    ...(action.targets === undefined ? {} : { targets: action.targets }),
    ...(action.commit === undefined ? {} : { commit: action.commit }),
    ...(action.reveal === undefined ? {} : { reveal: action.reveal }),
    ...(action.verifiedPayload === undefined ? {} : { verifiedPayload: action.verifiedPayload }),
    ...(input.submissionId === null ? {} : { submissionId: input.submissionId }),
    ...(input.canonicalCommand === undefined
      ? {}
      : { canonicalCommand: input.canonicalCommand }),
    ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
    ...(input.clientTime === undefined ? {} : { clientTime: input.clientTime }),
    ...(input.prevChainHash === undefined ? {} : { prevChainHash: input.prevChainHash }),
    ...(input.sig === undefined ? {} : { sig: input.sig }),
  };
}

function timeoutSystemInput(
  event: Extract<SessionEvent, { kind: 'resolution' }>,
): CanonicalInput | undefined {
  return event.systemInput
    ?? [...event.inputs].reverse().find((input) => input.submissionId === null);
}

function validateTimeoutAudit(
  header: SessionHeader,
  events: readonly SessionEvent[],
): void {
  for (const [index, event] of events.entries()) {
    if (event.kind === 'timeout') {
      if (typeof event.timeoutId !== 'string' || event.timeoutId.length === 0) {
        throw new TypeError('timeout audit event must name a non-empty timeoutId');
      }
      if (typeof event.reason !== 'string' || event.reason.length === 0) {
        throw new TypeError('timeout audit event must name a non-empty reason');
      }
      if (event.timeoutPolicyRef !== undefined
        && (typeof event.timeoutPolicyRef !== 'string'
          || event.timeoutPolicyRef.length === 0)) {
        throw new TypeError('timeout audit event timeoutPolicyRef must be non-empty');
      }
      const policy = header.seatKeys !== undefined
        && isReplayTickTimeoutPolicy(header.timeoutPolicy)
        ? header.timeoutPolicy
        : undefined;
      if (policy === undefined) {
        if (event.tick !== event.windowRef) {
          throw new TypeError(
            'timeout without a tick-bounded policy must identify the open tick',
          );
        }
      } else if (event.timeoutPolicyRef !== GAOS_TIMEOUT_POLICY_REF
        || event.tick !== event.windowRef + policy.windowTicks) {
        throw new TypeError(
          'timeout must occur at the declared header timeout-policy position',
        );
      }
      if (event.participantId !== null && !header.seats.includes(event.participantId)) {
        throw new TypeError('timeout audit participant must be a declared session seat');
      }
      const outcome = events[index + 1];
      if (outcome?.kind === 'rejection') {
        if (outcome.transitionRevision !== event.transitionRevision
          || outcome.tick !== event.windowRef) {
          throw new TypeError(
            'timeout audit event must immediately precede its matching rejection',
          );
        }
        continue;
      }
      if (outcome?.kind !== 'resolution'
        || outcome.cause !== 'timeout'
        || outcome.transitionRevision !== event.transitionRevision
        || outcome.tick !== event.windowRef
        || outcome.cursor !== event.windowRef) {
        throw new TypeError(
          'timeout audit event must immediately precede its matching resolution or rejection',
        );
      }
      const systemInput = timeoutSystemInput(outcome);
      if (!systemInput || systemInput.participantId !== event.participantId) {
        throw new TypeError('timeout audit participant must match the recorded system input');
      }
      if (event.participantId === null && systemInput.action.seat !== undefined) {
        throw new TypeError('window timeout audit input cannot name a participant seat');
      }
      if (event.participantId !== null
        && systemInput.action.seat !== event.participantId) {
        throw new TypeError('timeout audit participant must match the system action seat');
      }
    } else if (event.kind === 'resolution' && event.cause === 'timeout') {
      const timeout = events[index - 1];
      if (timeout?.kind !== 'timeout'
        || timeout.transitionRevision !== event.transitionRevision) {
        throw new TypeError('timeout resolution must immediately follow its audit event');
      }
    }
  }
}

/** Project a terminal live transcript without omitting reducer-backed transitions. */
export function finalizeReplay<TLevel>(
  transcript: SessionTranscript<TLevel>,
  options: FinalizeOptions,
): ReplayArtifact<TLevel> {
  if (!isObjectRecord(transcript)) {
    throw new TypeError('transcript must be an object');
  }
  if (!isObjectRecord(options)) {
    throw new TypeError('finalize options must be an object');
  }
  validateTimeoutAudit(transcript.header, transcript.events);
  const resolutions = transcript.events.filter(
    (event): event is Extract<SessionEvent, { kind: 'resolution' }> => event.kind === 'resolution',
  );
  const terminal = transcript.events.filter((event) => event.kind === 'resolution'
    || event.kind === 'control-transition' || event.kind === 'host-control-transition' || event.kind === 'interaction').at(-1);
  if (terminal && (!('result' in terminal) || !terminal.result)) {
    throw new SessionAdvanceError('terminal', 'the final state-changing event lacks result metadata; historical state cannot be inferred from an earlier resolution');
  }
  if (!terminal || !('result' in terminal) || !terminal.result || terminal.result.status === 'playing') {
    throw new SessionAdvanceError('terminal', 'only a terminal transcript can be finalized');
  }
  const records: ReplayRecord[] = [];
  for (const event of transcript.events) {
    if (event.kind === 'resolution') {
      const systemInput = event.cause === 'timeout'
        ? timeoutSystemInput(event)
        : undefined;
      records.push({
        kind: 'resolution',
        n: records.length,
        levelIndex: 0,
        tick: event.tick,
        inputs: event.inputs.map((input) => replayInput(input, options.perm)),
        cause: event.cause,
        ...(options.includeHostTime && event.hostTime !== undefined
          ? { hostTime: event.hostTime }
          : {}),
        ...(event.cause === 'timeout' && systemInput
          ? { systemInput: replayInput(systemInput, options.perm) }
          : {}),
      });
    } else if (event.kind === 'timeout') {
      records.push({
        kind: 'timeout',
        n: records.length,
        levelIndex: 0,
        tick: event.tick,
        timeoutId: event.timeoutId,
        windowRef: event.windowRef,
        participantId: event.participantId,
        reason: event.reason,
        ...(event.timeoutPolicyRef === undefined
          ? {}
          : { timeoutPolicyRef: event.timeoutPolicyRef }),
        ...(options.includeHostTime && event.hostTime !== undefined
          ? { hostTime: event.hostTime }
          : {}),
      });
    } else if (event.kind === 'extension') {
      records.push({
        kind: 'extension',
        n: records.length,
        levelIndex: 0,
        lane: event.lane,
        record: structuredClone(event.record),
        ...(options.includeHostTime && event.hostTime !== undefined
          ? { hostTime: event.hostTime }
          : {}),
      });
    } else if (event.kind === 'interest') {
      records.push({
        kind: 'interest',
        n: records.length,
        levelIndex: 0,
        tick: event.tick,
        cursor: event.cursor,
        participantId: event.participantId,
        submissionId: event.submissionId,
        scopeId: event.scopeId,
        declaration: structuredClone(event.declaration),
        canonicalCommand: event.canonicalCommand,
        ...(event.clientTime === undefined ? {} : { clientTime: event.clientTime }),
        ...(event.prevChainHash === undefined
          ? {}
          : { prevChainHash: event.prevChainHash }),
        ...(event.sig === undefined ? {} : { sig: event.sig }),
        ...(options.includeHostTime && event.hostTime !== undefined
          ? { hostTime: event.hostTime }
          : {}),
      });
    } else if (event.kind === 'control-transition' || event.kind === 'host-control-transition') {
      const control = {
        n: records.length, levelIndex: 0,
        tick: event.tick, cursor: event.cursor,
        controlId: event.controlId, control: structuredClone(event.control), canonicalControl: event.canonicalControl,
        ...(event.result === undefined ? {} : { result: structuredClone(event.result) }),
        ...(options.includeHostTime && event.hostTime !== undefined ? { hostTime: event.hostTime } : {}),
      };
      records.push(event.kind === 'host-control-transition'
        ? { ...control, kind: 'host-control-transition', actorId: event.actorId, result: structuredClone(event.result) }
        : { ...control, kind: 'control-transition', participantId: event.participantId });
    } else if (event.kind === 'interaction') {
      records.push({
        kind: 'interaction',
        n: records.length,
        levelIndex: 0,
        tick: event.tick,
        cursor: event.cursor,
        participantId: event.participantId,
        submissionId: event.submissionId,
        command: structuredClone(event.command),
        canonicalCommand: event.canonicalCommand,
        ...(event.clientTime === undefined ? {} : { clientTime: event.clientTime }),
        ...(event.prevChainHash === undefined
          ? {}
          : { prevChainHash: event.prevChainHash }),
        ...(event.sig === undefined ? {} : { sig: event.sig }),
        ...(options.includeHostTime && event.hostTime !== undefined
          ? { hostTime: event.hostTime }
          : {}),
      });
    } else if (event.kind === 'seat-signature') {
      records.push({
        kind: 'seat-signature',
        n: records.length,
        levelIndex: 0,
        tick: event.tick,
        participantId: event.participantId,
        clientTime: event.clientTime,
        prevChainHash: event.prevChainHash,
        sig: event.sig,
        ...(options.includeHostTime && event.hostTime !== undefined
          ? { hostTime: event.hostTime }
          : {}),
      });
    } else if (event.kind === 'checkpoint') {
      records.push({
        kind: 'checkpoint',
        n: records.length,
        levelIndex: 0,
        tick: event.tick,
        digest: event.digest,
        ...(options.includeHostTime && event.hostTime !== undefined
          ? { hostTime: event.hostTime }
          : {}),
      });
    } else if (event.kind === 'rejection') {
      records.push({
        kind: 'commit-mismatch',
        n: records.length,
        levelIndex: 0,
        tick: event.tick,
        participantId: event.participantId,
        submissionId: event.submissionId,
        commitmentId: event.commitmentId,
        scheme: event.scheme,
        ...(event.canonicalCommand === undefined
          ? {}
          : { canonicalCommand: event.canonicalCommand }),
        ...(event.cursor === undefined ? {} : { cursor: event.cursor }),
        ...(event.clientTime === undefined ? {} : { clientTime: event.clientTime }),
        ...(event.prevChainHash === undefined
          ? {}
          : { prevChainHash: event.prevChainHash }),
        ...(event.sig === undefined ? {} : { sig: event.sig }),
        ...(options.includeHostTime && event.hostTime !== undefined
          ? { hostTime: event.hostTime }
          : {}),
        ...(options.visibility && options.visibility !== 'full'
          ? {}
          : { attemptedReveal: structuredClone(event.attemptedReveal) }),
      });
    }
  }
  const replayActions = resolutions.flatMap((event) => event.inputs.map((input) => ({
    ...replayInput(input, options.perm),
    tick: event.tick,
  })));
  const extensions: JsonObject = {
    ...(options.extensions ?? {}),
    ...(transcript.header.dmath === undefined
      ? {}
      : { dmath: structuredClone(transcript.header.dmath) as unknown as JsonValue }),
  };
  return createReplayArtifact<TLevel>({
    ...(options.systemActions?.length ? { systemActions: options.systemActions } : {}),
    sessionId: transcript.header.sessionId,
    game: transcript.header.game,
    seed: transcript.header.seed,
    seedPolicy: transcript.header.seedPolicy,
    perm: options.perm,
    levels: [{
      id: transcript.header.levelId,
      ...(transcript.header.levelVersion === undefined
        ? {}
        : { version: transcript.header.levelVersion }),
      ...(transcript.header.seedPolicy === 'explicit'
        ? { seed: transcript.header.seed }
        : {}),
      level: transcript.header.level,
      result: {
        status: terminal.result.status,
        stars: terminal.result.stars,
        actionsUsed: terminal.result.actionsUsed,
      },
    }],
    actions: replayActions.map((action, n) => ({
      ...action,
      n,
      levelIndex: 0,
    })),
    records,
    ...(transcript.header.seatKeys === undefined
      ? {}
      : { seatKeys: structuredClone(transcript.header.seatKeys) }),
    ...(transcript.header.signaturePolicy === undefined
      ? {}
      : { signaturePolicy: structuredClone(transcript.header.signaturePolicy) }),
    ...(transcript.header.timeoutPolicy === undefined
      ? {}
      : { timeoutPolicy: structuredClone(transcript.header.timeoutPolicy) }),
    ...(options.visibility === undefined ? {} : { visibility: options.visibility }),
    ...(Object.keys(extensions).length === 0 ? {} : { extensions }),
  });
}

/**
 * Project an ordered, terminal sequence of one-level kernel transcripts into
 * one portable multi-level run. Per-level seeds must already equal the
 * derivation from `options.seed`.
 */
export function finalizeRunReplay<TLevel>(
  transcripts: readonly SessionTranscript<TLevel>[],
  options: FinalizeRunOptions,
): ReplayArtifact<TLevel> {
  if (!Array.isArray(transcripts as unknown)) {
    throw new TypeError('transcripts must be an array');
  }
  if (!isObjectRecord(options)) {
    throw new TypeError('finalize options must be an object');
  }
  if (transcripts.length === 0) {
    throw new RangeError('a run replay requires at least one transcript');
  }
  for (const [levelIndex, transcript] of transcripts.entries()) {
    if (!isObjectRecord(transcript)) {
      throw new TypeError(`run transcript ${levelIndex} must be an object`);
    }
  }
  if (!Number.isSafeInteger(options.seed)
    || options.seed < 0
    || options.seed > 0xffff_ffff) {
    throw new RangeError('run seed must be an unsigned 32-bit integer');
  }
  const first = transcripts[0]!;
  const game = canonicalJson(first.header.game);
  const dmath = canonicalJson(first.header.dmath ?? null);
  const timeoutPolicy = canonicalJson(first.header.timeoutPolicy ?? null);
  const seatKeys = canonicalJson(first.header.seatKeys ?? null);
  const signaturePolicy = canonicalJson(first.header.signaturePolicy ?? null);
  const levels = [];
  const actions = [];
  const records: ReplayRecord[] = [];
  for (const [levelIndex, transcript] of transcripts.entries()) {
    if (transcript.header.sessionId !== first.header.sessionId) {
      throw new TypeError(`run transcript ${levelIndex} has a different sessionId`);
    }
    if (canonicalJson(transcript.header.game) !== game) {
      throw new TypeError(`run transcript ${levelIndex} has a different game`);
    }
    if (canonicalJson(transcript.header.dmath ?? null) !== dmath) {
      throw new TypeError(`run transcript ${levelIndex} has a different dmath declaration`);
    }
    if (canonicalJson(transcript.header.timeoutPolicy ?? null) !== timeoutPolicy) {
      throw new TypeError(`run transcript ${levelIndex} has a different timeout policy`);
    }
    if (canonicalJson(transcript.header.seatKeys ?? null) !== seatKeys
      || canonicalJson(transcript.header.signaturePolicy ?? null) !== signaturePolicy) {
      throw new TypeError(`run transcript ${levelIndex} has a different signature roster or policy`);
    }
    if (transcript.header.seedPolicy !== 'explicit') {
      throw new TypeError(
        `run transcript ${levelIndex} must record its derived level seed as explicit`,
      );
    }
    const expectedSeed = runLevelSeed(options.seed, levelIndex);
    if (transcript.header.seed !== expectedSeed) {
      throw new TypeError(
        `run transcript ${levelIndex} seed must equal runLevelSeed(runSeed, ${levelIndex})`,
      );
    }
    const segment = finalizeReplay(transcript, {
      perm: options.perm,
      // Each segment validates on its own, so it needs the same roster as the
      // composed run or a level containing a host control fails here first.
      ...(options.systemActions?.length ? { systemActions: options.systemActions } : {}),
      ...(options.visibility === undefined ? {} : { visibility: options.visibility }),
      ...(options.includeHostTime === undefined
        ? {}
        : { includeHostTime: options.includeHostTime }),
    });
    const level = segment.header.levels[0]!;
    if (levelIndex < transcripts.length - 1
      && (options.advancePolicy ?? 'win-to-advance') === 'win-to-advance'
      && level.result.status !== 'won') {
      throw new TypeError(`run transcript ${levelIndex} must be won before another level`);
    }
    levels.push({
      id: level.id,
      ...(level.version === undefined ? {} : { version: level.version }),
      level: level.level,
      result: level.result,
    });
    for (const action of segment.actions) {
      const { kind: _kind, ...input } = action;
      actions.push({
        ...input,
        n: actions.length,
        levelIndex,
      });
    }
    for (const record of segment.records ?? []) {
      records.push({
        ...record,
        n: records.length,
        levelIndex,
      });
    }
  }

  const extensions: JsonObject = {
    ...(options.extensions ?? {}),
    ...(first.header.dmath === undefined
      ? {}
      : { dmath: structuredClone(first.header.dmath) as unknown as JsonValue }),
  };
  return createReplayArtifact<TLevel>({
    ...(options.systemActions?.length ? { systemActions: options.systemActions } : {}),
    sessionId: first.header.sessionId,
    game: first.header.game,
    seed: options.seed,
    seedPolicy: GAOS_REPLAY_DERIVED_SEEDS,
    perm: options.perm,
    levels,
    actions,
    records,
    ...(first.header.seatKeys === undefined
      ? {}
      : { seatKeys: structuredClone(first.header.seatKeys) }),
    ...(first.header.signaturePolicy === undefined
      ? {}
      : { signaturePolicy: structuredClone(first.header.signaturePolicy) }),
    ...(first.header.timeoutPolicy === undefined
      ? {}
      : { timeoutPolicy: structuredClone(first.header.timeoutPolicy) }),
    ...(options.visibility === undefined ? {} : { visibility: options.visibility }),
    ...(Object.keys(extensions).length === 0 ? {} : { extensions }),
  });
}
