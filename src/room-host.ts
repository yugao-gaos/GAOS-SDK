import { bytesToHex, sha256 } from './engine/commitment.js';
import type { SessionView } from './engine/contracts.js';
import type { ReplayGameRef, ReplaySeedPolicy } from './engine/replay-format.js';
import {
  makeTickId,
  PROTOCOL_ID,
  PROTOCOL_VERSION,
  type CommandSubmission,
  type JsonValue,
} from './protocol.js';
import {
  createSessionKernel,
  rehydrateKernel,
  type CommandContext,
  type CommandReceipt,
  type HostControlTransitionContext,
  type HostControlTransitionReceipt,
  type ObservationDelta,
  type SessionHeader,
  type SessionKernelOptions,
  type SessionLimits,
  type SessionTranscript,
} from './session.js';
import {
  SessionKernelHost,
  type SessionEventStore,
} from './session-host.js';

/**
 * Turn rooms.
 *
 * A turn room hosts one match of a turn-based game on top of a session kernel
 * and its host lane. It owns the parts every hosted table repeats: one
 * transition at a time, storing before sending, refusing a command sent for
 * another seat, the room's own moves (the game master's side: an opponent's
 * turn, a scripted phase change), and filling seats that no player controls
 * with AI choices until a player has to decide.
 *
 * Rules stay in the product. Sockets, storage, and accounts stay in the host.
 */

/** Durable storage for one room: its event log and its session header. */
export interface TurnRoomStore<TLevel> extends SessionEventStore {
  header(): Promise<SessionHeader<TLevel> | undefined>;
  saveHeader(header: SessionHeader<TLevel>): Promise<void>;
}

/** Product rules for one turn room. Every callback must be deterministic. */
export interface TurnRoomRules<
  TLevel,
  TState,
  TCommand extends JsonValue,
  TView extends SessionView,
  THostMove extends JsonValue = JsonValue,
> {
  init(level: TLevel, seed: number): TState;
  /** Apply one seat's command. Throw to refuse it; nothing is stored. */
  apply(state: TState, seat: string, command: TCommand, context: CommandContext): TState;
  /** Apply one of the room's own moves. Throw to refuse it. */
  applyHostMove?(state: TState, move: THostMove, context: HostControlTransitionContext): TState;
  /** The room's next own move, or undefined when the room has nothing to do. */
  nextHostMove?(state: TState): THostMove | undefined;
  /** Seats whose decision the game is waiting for, in the order to ask them. */
  pendingSeats(state: TState): readonly string[];
  /** An AI choice for a seat, or undefined when it has none and the room should wait. */
  chooseFor?(state: TState, seat: string): TCommand | undefined;
  /** Whether a seat is played by the room. Defaults to seats with no player. */
  isAiSeat?(state: TState, seat: string): boolean;
  /** True once the match is over; the room then makes no more moves. */
  isOver(state: TState): boolean;
  view(state: TState): TView;
  viewFor?(state: TState, seat: string): TView;
  replayMetrics?(state: TState): { actionsUsed: number };
}

/** What a turn room is opened with. */
export interface TurnRoomOptions<
  TLevel,
  TState,
  TCommand extends JsonValue,
  TView extends SessionView,
  THostMove extends JsonValue = JsonValue,
> {
  sessionId: string;
  game: ReplayGameRef;
  levelId: string;
  levelVersion?: string | number;
  level: TLevel;
  seed: number;
  /** Defaults to `'explicit'`. */
  seedPolicy?: ReplaySeedPolicy;
  /** Every seat at the table. Sorted copies are used, as GAOS compares sorted windows. */
  seats: readonly string[];
  /** Seats a player controls. The rest are AI seats unless `rules.isAiSeat` says otherwise. */
  playerSeats?: readonly string[];
  rules: TurnRoomRules<TLevel, TState, TCommand, TView, THostMove>;
  store: TurnRoomStore<TLevel>;
  /** Sends stored changes to the seats. A failure is reported, never turned into a failed command. */
  publish(deltas: readonly ObservationDelta<TView>[]): void | Promise<void>;
  /** Defaults to `'none'` for byte-reproducible transcripts. */
  hostTime?: (() => number) | 'none';
  limits?: SessionLimits;
  /** The host principal recorded for the room's own moves. Defaults to `'room'`. */
  hostActorId?: string;
  /** Idempotency key for a room move. Defaults to `room:<next revision>`. */
  hostMoveId?(move: THostMove, nextRevision: number): string;
  /** Submission id for an AI seat's command. Defaults to `ai:<next revision>`. */
  aiSubmissionId?(seat: string, nextRevision: number): string;
  /** Advance on open and after each accepted command. Defaults to true. */
  autoAdvance?: boolean;
  /** Most moves one `advance` makes. Defaults to no limit. */
  maxStepsPerAdvance?: number;
  /** Called when publishing or an automatic advance fails. Defaults to console.error. */
  onError?(error: unknown, during: 'publish' | 'advance'): void;
}

/** What an accepted command returns: in a turn room every command settles at once. */
export type TurnRoomReceipt = Extract<CommandReceipt, { effect: 'interaction' }>;

/** A hosted turn-based match. */
export interface TurnRoom<TState, TCommand extends JsonValue, TView, THostMove extends JsonValue = JsonValue> {
  readonly sessionId: string;
  readonly seats: readonly string[];
  /** The tick every command is stamped with: a turn room never advances ticks. */
  readonly tick: { tickId: string; revision: number };
  /** Accept one seat's command. A repeated submission id returns its first receipt. */
  submit(seat: string, submission: CommandSubmission<TCommand>): Promise<TurnRoomReceipt>;
  /** Make one of the room's own moves now, for example from an admin tool. */
  hostMove(move: THostMove): Promise<HostControlTransitionReceipt>;
  /** Make the room's moves and the AI seats' moves until a player must decide. Returns the moves made. */
  advance(): Promise<number>;
  /** The whole current view for a seat that has just connected or resynchronised. */
  snapshot(seat: string): Promise<ObservationDelta<TView>>;
  /** Resolves once nothing queued is left for the room to do. */
  settled(): Promise<void>;
  /** The room's own state, hidden information included. Never send it to a player. */
  state(): TState;
  /** The accepted events, for replay verification and records. */
  transcript(): Promise<SessionTranscript<unknown>>;
}

/** Open a turn room, or resume it from its stored events. */
export async function openTurnRoom<
  TLevel,
  TState,
  TCommand extends JsonValue,
  TView extends SessionView,
  THostMove extends JsonValue = JsonValue,
>(
  options: TurnRoomOptions<TLevel, TState, TCommand, TView, THostMove>,
): Promise<TurnRoom<TState, TCommand, TView, THostMove>> {
  const { rules, store } = options;
  const seats = [...options.seats].sort();
  if (seats.length === 0) throw new TypeError('A room needs at least one seat.');
  if (new Set(seats).size !== seats.length) throw new TypeError('Seats must be unique.');
  const playerSeats = new Set(options.playerSeats ?? seats);
  for (const seat of playerSeats) {
    if (!seats.includes(seat)) throw new TypeError(`Player seat ${seat} is not at this table.`);
  }
  const isAiSeat = rules.isAiSeat ?? ((_state: TState, seat: string) => !playerSeats.has(seat));
  const actorId = options.hostActorId ?? 'room';
  const hostMoveId = options.hostMoveId ?? ((_move: THostMove, next: number) => `room:${next}`);
  const aiSubmissionId = options.aiSubmissionId ?? ((_seat: string, next: number) => `ai:${next}`);
  const report = options.onError ?? ((error: unknown, during: string) => {
    console.error(`The room could not ${during === 'publish' ? 'send a change' : 'advance'}.`, error);
  });
  const limit = options.maxStepsPerAdvance ?? Infinity;

  // The kernel keeps its state to itself; the room needs it to move for the
  // room and for AI seats, so every reducer callback hands its result back.
  let made: TState | undefined;
  const keep = (next: TState) => (made = next);

  const kernelOptions: SessionKernelOptions<TLevel, TState, TCommand, TView> = {
    sessionId: options.sessionId,
    game: options.game,
    levelId: options.levelId,
    ...(options.levelVersion === undefined ? {} : { levelVersion: options.levelVersion }),
    level: options.level,
    seed: options.seed,
    seedPolicy: options.seedPolicy ?? 'explicit',
    seats,
    cadence: { mode: 'turns' },
    hostTime: options.hostTime ?? 'none',
    ...(options.limits === undefined ? {} : { limits: options.limits }),
    reducer: {
      init: (level, seed) => keep(rules.init(level, seed)),
      advance: () => { throw new Error('A turn room has no tick to resolve.'); },
      view: (state) => rules.view(state),
      viewFor: (state, seat) => (rules.viewFor ?? ((s: TState) => rules.view(s)))(state, seat),
      ...(rules.replayMetrics ? { replayMetrics: rules.replayMetrics } : {}),
    },
    // Every command settles at once as an interaction.
    classifyCommand: (state: TState, command: TCommand, context: CommandContext) => ({
      kind: 'interaction',
      state: keep(rules.apply(state, context.participantId, command, context)),
    }),
    applyHostControlTransition: (state: TState, move: JsonValue, context: HostControlTransitionContext) => {
      if (!rules.applyHostMove) throw new Error('This room makes no moves of its own.');
      return keep(rules.applyHostMove(state, move as THostMove, context));
    },
  };

  const header = await store.header();
  const kernel = header
    ? rehydrateKernel(kernelOptions, { header, events: await store.load() })
    : createSessionKernel(kernelOptions);
  if (!header) await store.saveHeader(kernel.sessionHeader());
  if (made === undefined) throw new Error('The rules did not produce a starting state.');
  let state: TState = made;
  let revision = kernel.snapshot(seats[0]!).transitionRevision;

  // A change is stored before it is sent. A seat that misses one asks for the
  // whole view again, so a failed send must never look like a failed command.
  const host = new SessionKernelHost<TCommand, TView, TLevel>(kernel, store, async (deltas) => {
    try { await options.publish(deltas); } catch (error) { report(error, 'publish'); }
  });
  const tick = { tickId: makeTickId(options.sessionId, 0), revision: 0 };

  // One transition at a time, so `made` belongs to the transition being awaited.
  let lane: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    const result = lane.then(work);
    lane = result.catch(() => undefined);
    return result;
  };
  async function settle<T extends { transitionRevision: number }>(transition: () => Promise<T>): Promise<T> {
    made = undefined;
    const receipt = await transition();
    if (made !== undefined) state = made;
    revision = Math.max(revision, receipt.transitionRevision);
    return receipt;
  }
  const command = (submission: CommandSubmission<TCommand>) =>
    settle(() => host.command(submission) as Promise<TurnRoomReceipt>);
  const ownMove = (move: THostMove) => settle(() => host.hostControl({
    actorId,
    controlId: hostMoveId(move, revision + 1),
    control: move,
  }));

  async function advance(): Promise<number> {
    let steps = 0;
    while (!rules.isOver(state) && steps < limit) {
      const move = rules.nextHostMove?.(state);
      if (move !== undefined) {
        await ownMove(move);
        steps += 1;
        continue;
      }
      const seat = rules.pendingSeats(state).find((pending) => isAiSeat(state, pending));
      const choice = seat === undefined ? undefined : rules.chooseFor?.(state, seat);
      if (seat === undefined || choice === undefined) break;
      await command(seatCommand({ sessionId: options.sessionId, tick }, seat, aiSubmissionId(seat, revision + 1), choice));
      steps += 1;
    }
    return steps;
  }
  const autoAdvance = options.autoAdvance ?? true;
  const moveOn = () => {
    if (!autoAdvance) return;
    void inTurn(advance).catch((error) => report(error, 'advance'));
  };
  moveOn();

  return {
    sessionId: options.sessionId,
    seats,
    tick,
    submit(seat, submission) {
      const receipt = inTurn(async () => {
        if (submission.participantId !== seat) {
          throw new Error('The command is assigned to the wrong seat.');
        }
        return command(submission);
      });
      // Queued behind the command: the room then answers for itself and its AI seats.
      moveOn();
      return receipt;
    },
    hostMove(move) {
      const receipt = inTurn(() => ownMove(move));
      moveOn();
      return receipt;
    },
    advance: () => inTurn(advance),
    snapshot: (seat) => host.inspect((read) => read.snapshot(seat)),
    settled: () => lane.then(() => undefined),
    state: () => state,
    transcript: () => host.inspect((read) => read.liveTranscript()),
  };
}

/* ----------------------------------------------------------------------- */
/* Idle hints                                                               */
/* ----------------------------------------------------------------------- */

export {
  createIdleHints,
  type IdleHint,
  type IdleHintDecision,
  type IdleHints,
  type IdleHintScheduler,
  type IdleHintsOptions,
} from './idle-hints.js';

/* ----------------------------------------------------------------------- */
/* Seats and tickets                                                        */
/* ----------------------------------------------------------------------- */

/** The player that owns each seat, as the host verified it. */
export type SeatOwners = Readonly<Partial<Record<string, string>>>;

/** Check that every owned seat is at the table and that no player owns two seats. */
export function assertSeatOwners(owners: SeatOwners, seats: readonly string[]): void {
  const entries = Object.entries(owners).filter((entry): entry is [string, string] => typeof entry[1] === 'string');
  if (entries.length === 0) throw new Error('A room needs at least one player.');
  const players = entries.map(([, owner]) => owner);
  if (new Set(players).size !== players.length) throw new Error('Each seat needs its own player.');
  for (const [seat] of entries) {
    if (!seats.includes(seat)) throw new Error(`Seat ${seat} is not at this table.`);
  }
}

/** The seat a player owns, if any. */
export function seatOf(owners: SeatOwners, player: string): string | undefined {
  return Object.keys(owners).find((seat) => owners[seat] === player);
}

/** A stored ticket: only its digest is kept, never the ticket itself. */
export interface SeatTicketRecord {
  digest: string;
  seat: string;
  /** UTC milliseconds after which the ticket no longer admits anyone. */
  expires: number;
}

/** Where tickets are kept. `take` must remove the ticket so it admits once. */
export interface SeatTicketStore {
  put(record: SeatTicketRecord): void | Promise<void>;
  /** Remove an unexpired ticket and return its seat, or undefined. */
  take(digest: string, now: number): string | undefined | Promise<string | undefined>;
  /** Forget expired tickets. Optional. */
  prune?(now: number): void | Promise<void>;
}

export class InMemorySeatTicketStore implements SeatTicketStore {
  private readonly records = new Map<string, SeatTicketRecord>();
  put(record: SeatTicketRecord): void { this.records.set(record.digest, { ...record }); }
  take(digest: string, now: number): string | undefined {
    const record = this.records.get(digest);
    if (!record) return undefined;
    this.records.delete(digest);
    return record.expires >= now ? record.seat : undefined;
  }
  prune(now: number): void {
    for (const [digest, record] of this.records) if (record.expires < now) this.records.delete(digest);
  }
  get size(): number { return this.records.size; }
}

const TICKET_PATTERN = /^[a-f0-9]{64}$/;
const encoder = new TextEncoder();

/**
 * The stored digest of a ticket. A ticket bound to a player is only accepted
 * together with that player's identity, so a leaked ticket alone admits nobody.
 */
export function seatTicketDigest(ticket: string, player?: string): string {
  return bytesToHex(sha256(encoder.encode(player === undefined ? ticket : `${ticket}:${player}`)));
}

export interface SeatTicketsOptions {
  /** How long a ticket admits. Defaults to five minutes. */
  lifetimeMs?: number;
  now?(): number;
  /** Fills a buffer with random bytes. Defaults to `crypto.getRandomValues`. */
  random?(bytes: Uint8Array<ArrayBuffer>): Uint8Array;
}

/** Short-lived, single-use tickets that admit one connection to one seat. */
export class SeatTickets {
  private readonly lifetimeMs: number;
  private readonly now: () => number;
  private readonly random: (bytes: Uint8Array<ArrayBuffer>) => Uint8Array;

  constructor(private readonly store: SeatTicketStore, options: SeatTicketsOptions = {}) {
    this.lifetimeMs = options.lifetimeMs ?? 5 * 60_000;
    this.now = options.now ?? (() => Date.now());
    this.random = options.random ?? ((bytes) => crypto.getRandomValues(bytes));
  }

  /** Issue a ticket for a seat. Pass `boundTo` to require that player when it is redeemed. */
  async issue(seat: string, boundTo?: string): Promise<{ seat: string; ticket: string; expires: number }> {
    const now = this.now();
    await this.store.prune?.(now);
    const ticket = bytesToHex(this.random(new Uint8Array(new ArrayBuffer(32))));
    const expires = now + this.lifetimeMs;
    await this.store.put({ digest: seatTicketDigest(ticket, boundTo), seat, expires });
    return { seat, ticket, expires };
  }

  /** Spend a ticket. Returns its seat, or undefined when it is unknown, used, expired, or bound to someone else. */
  async redeem(ticket: string, player?: string): Promise<string | undefined> {
    if (!TICKET_PATTERN.test(ticket)) return undefined;
    return this.store.take(seatTicketDigest(ticket, player), this.now());
  }
}

/** Build the command envelope an AI or a test sends for a seat. */
export function seatCommand<TCommand extends JsonValue>(
  room: { sessionId: string; tick: { tickId: string; revision: number } },
  seat: string,
  submissionId: string,
  command: TCommand,
): CommandSubmission<TCommand> {
  return {
    protocol: PROTOCOL_ID,
    protocolVersion: PROTOCOL_VERSION,
    sessionId: room.sessionId,
    ...room.tick,
    participantId: seat,
    submissionId,
    command,
  };
}
