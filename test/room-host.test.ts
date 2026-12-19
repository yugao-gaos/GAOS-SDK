import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { SessionView } from '../src/engine/index.js';
import type { JsonValue } from '../src/protocol.js';
import type { SessionEvent, SessionHeader } from '../src/session.js';
import { InMemorySessionEventStore } from '../src/session-host.js';
import {
  InMemorySeatTicketStore,
  SeatTickets,
  assertSeatOwners,
  openTurnRoom,
  seatCommand,
  seatOf,
  seatTicketDigest,
  type TurnRoomRules,
  type TurnRoomStore,
} from '../src/room-host.js';

// A small race: each round every seat adds 1-3 to the pot once, then the room
// closes the round. The first round that ends with the pot at 12 or more ends it.
interface Level { [key: string]: JsonValue; target: number }
interface State { pot: number; round: number; moved: string[]; closed: number; secret: number }
type Command = { add: number };
type Move = { type: 'close-round' };
type View = SessionView & { pot: number; round: number; you?: string };

const seats = ['north', 'south'];
const rules: TurnRoomRules<Level, State, Command, View, Move> = {
  init: (_level, seed) => ({ pot: 0, round: 1, moved: [], closed: 0, secret: seed }),
  apply: (state, seat, command) => {
    if (state.moved.includes(seat)) throw new Error('Already moved this round.');
    if (![1, 2, 3].includes(command.add)) throw new Error('Add 1, 2 or 3.');
    return { ...state, pot: state.pot + command.add, moved: [...state.moved, seat] };
  },
  applyHostMove: (state, move) => {
    if (move.type !== 'close-round' || state.moved.length < seats.length) throw new Error('Not now.');
    return { ...state, round: state.round + 1, moved: [], closed: state.closed + 1 };
  },
  nextHostMove: (state) => (state.moved.length === seats.length ? { type: 'close-round' } : undefined),
  pendingSeats: (state) => seats.filter((seat) => !state.moved.includes(seat)),
  chooseFor: () => ({ add: 2 }),
  isOver: (state) => state.moved.length === 0 && state.pot >= 12,
  view: (state) => ({ status: state.pot >= 12 && state.moved.length === 0 ? 'ended' : 'playing', pot: state.pot, round: state.round }),
  viewFor: (state, seat) => ({ status: 'playing', pot: state.pot, round: state.round, you: seat }),
  replayMetrics: (state) => ({ actionsUsed: state.round }),
};

class MemoryRoomStore extends InMemorySessionEventStore implements TurnRoomStore<Level> {
  private saved?: SessionHeader<Level>;
  persisted = 0;
  override async persist(events: readonly SessionEvent[]) { this.persisted += 1; return super.persist(events); }
  async header() { return this.saved && structuredClone(this.saved); }
  async saveHeader(header: SessionHeader<Level>) { this.saved = structuredClone(header); }
}

const open = (store = new MemoryRoomStore(), extra: Partial<Parameters<typeof openTurnRoom<Level, State, Command, View, Move>>[0]> = {}) =>
  openTurnRoom<Level, State, Command, View, Move>({
    sessionId: 'race-1',
    game: { id: 'race', version: '1', adapter: { id: 'room-test', version: '1' } },
    levelId: 'pot',
    level: { target: 12 },
    seed: 7,
    seats: ['south', 'north'],
    playerSeats: ['north'],
    rules,
    store,
    publish: () => undefined,
    ...extra,
  });

describe('turn rooms', () => {
  it('fills AI seats and makes its own moves until a player must decide', async () => {
    const sent: unknown[] = [];
    const room = await open(undefined, { publish: (deltas) => { sent.push(...deltas); } });
    expect(room.seats).toEqual(['north', 'south']);
    await room.settled();
    // The AI seat moved; the room waits for the player.
    expect(room.state()).toMatchObject({ pot: 2, moved: ['south'] });

    const receipt = await room.submit('north', seatCommand(room, 'north', 'n1', { add: 3 }));
    expect(receipt.effect).toBe('interaction');
    await room.settled();
    // The room closed the round and the AI moved again.
    expect(room.state()).toMatchObject({ pot: 7, round: 2, moved: ['south'], closed: 1 });
    expect(sent.length).toBeGreaterThan(0);

    const snapshot = await room.snapshot('north');
    expect(JSON.stringify(snapshot)).toContain('"you":"north"');
    expect(JSON.stringify(snapshot)).not.toContain('secret');

    const kinds = (await room.transcript()).events.map((event) => event.kind);
    expect(kinds).toContain('interaction');
    expect(kinds).toContain('host-control-transition');
  });

  it('refuses a command for another seat and a command the rules refuse, storing nothing', async () => {
    const store = new MemoryRoomStore();
    const room = await open(store);
    await room.settled();
    const before = store.persisted;
    await expect(room.submit('north', seatCommand(room, 'south', 'x', { add: 1 }))).rejects.toThrow('wrong seat');
    await expect(room.submit('north', seatCommand(room, 'north', 'y', { add: 9 }))).rejects.toThrow('Add 1, 2 or 3.');
    await room.settled();
    expect(store.persisted).toBe(before);
    expect(room.state().pot).toBe(2);
  });

  it('settles a repeated submission once', async () => {
    const room = await open(undefined, { autoAdvance: false });
    const first = await room.submit('north', seatCommand(room, 'north', 'same', { add: 1 }));
    const again = await room.submit('north', seatCommand(room, 'north', 'same', { add: 1 }));
    expect(first.status).toBe('accepted');
    expect(again.status).toBe('duplicate');
    expect(room.state().pot).toBe(1);
  });

  it('resumes from its stored events with the same state', async () => {
    const store = new MemoryRoomStore();
    const room = await open(store);
    await room.submit('north', seatCommand(room, 'north', 'n1', { add: 1 }));
    await room.settled();
    const events = (await store.load()).length;

    const resumed = await open(store);
    await resumed.settled();
    expect(resumed.state()).toEqual(room.state());
    expect((await store.load()).length).toBe(events);
  });

  it('plays a match with no players to the end, a few moves at a time', async () => {
    const room = await open(undefined, { playerSeats: [], autoAdvance: false, maxStepsPerAdvance: 3 });
    expect(await room.advance()).toBe(3);
    let total = 3;
    while (!rules.isOver(room.state())) total += await room.advance();
    expect(room.state().pot).toBeGreaterThanOrEqual(12);
    expect(await room.advance()).toBe(0);
    expect(total).toBe(9);
  });

  it('lets the rules decide which seats the room plays', async () => {
    const room = await open(undefined, { rules: { ...rules, isAiSeat: () => false } });
    await room.settled();
    expect(room.state().pot).toBe(0);
  });

  it('keeps a command when sending its change fails', async () => {
    const onError = vi.fn();
    const room = await open(undefined, {
      publish: () => { throw new Error('socket closed'); },
      onError,
    });
    await room.settled();
    await expect(room.submit('north', seatCommand(room, 'north', 'n1', { add: 1 }))).resolves.toMatchObject({ status: 'accepted' });
    expect(onError).toHaveBeenCalledWith(expect.any(Error), 'publish');
  });

  it('accepts a manual room move and refuses one the rules refuse', async () => {
    const room = await open(undefined, { autoAdvance: false });
    await expect(room.hostMove({ type: 'close-round' })).rejects.toThrow('Not now.');
    await room.submit('north', seatCommand(room, 'north', 'n', { add: 1 }));
    await room.submit('south', seatCommand(room, 'south', 's', { add: 1 }));
    await expect(room.hostMove({ type: 'close-round' })).resolves.toMatchObject({ status: 'accepted', actorId: 'room' });
    expect(room.state().round).toBe(2);
  });

  it('rejects tables it cannot host', async () => {
    await expect(open(undefined, { seats: [] })).rejects.toThrow('at least one seat');
    await expect(open(undefined, { seats: ['a', 'a'] })).rejects.toThrow('unique');
    await expect(open(undefined, { playerSeats: ['east'] })).rejects.toThrow('not at this table');
  });
});

describe('seat owners', () => {
  it('requires one seat per player at this table', () => {
    expect(() => assertSeatOwners({ north: 'ada' }, seats)).not.toThrow();
    expect(() => assertSeatOwners({}, seats)).toThrow('at least one player');
    expect(() => assertSeatOwners({ north: 'ada', south: 'ada' }, seats)).toThrow('its own player');
    expect(() => assertSeatOwners({ east: 'ada' }, seats)).toThrow('not at this table');
    expect(seatOf({ north: 'ada', south: 'bo' }, 'bo')).toBe('south');
    expect(seatOf({ north: 'ada' }, 'cy')).toBeUndefined();
  });
});

describe('seat tickets', () => {
  const sha = (text: string) => createHash('sha256').update(text).digest('hex');

  it('admits once, before it expires', async () => {
    let now = 1_000;
    const store = new InMemorySeatTicketStore();
    const tickets = new SeatTickets(store, { now: () => now, lifetimeMs: 100 });
    const { ticket, seat, expires } = await tickets.issue('north');
    expect(seat).toBe('north');
    expect(expires).toBe(1_100);
    expect(ticket).toMatch(/^[a-f0-9]{64}$/);
    expect(await tickets.redeem(ticket)).toBe('north');
    expect(await tickets.redeem(ticket)).toBeUndefined();

    const late = await tickets.issue('south');
    now = 1_101;
    expect(await tickets.redeem(late.ticket)).toBeUndefined();
  });

  it('binds a ticket to its player when asked', async () => {
    const tickets = new SeatTickets(new InMemorySeatTicketStore());
    const bound = await tickets.issue('north', 'ada');
    expect(await tickets.redeem(bound.ticket)).toBeUndefined();
    const again = await tickets.issue('north', 'ada');
    expect(await tickets.redeem(again.ticket, 'bo')).toBeUndefined();
    const third = await tickets.issue('north', 'ada');
    expect(await tickets.redeem(third.ticket, 'ada')).toBe('north');
  });

  it('stores only the SHA-256 digest and refuses malformed tickets', async () => {
    const store = new InMemorySeatTicketStore();
    const tickets = new SeatTickets(store, { random: (bytes) => bytes.fill(0xab) });
    const { ticket } = await tickets.issue('north', 'ada');
    expect(ticket).toBe('ab'.repeat(32));
    expect(seatTicketDigest(ticket)).toBe(sha(ticket));
    expect(seatTicketDigest(ticket, 'ada')).toBe(sha(`${ticket}:ada`));
    expect(await tickets.redeem('not-a-ticket')).toBeUndefined();
    expect(await tickets.redeem(ticket.toUpperCase(), 'ada')).toBeUndefined();
  });

  it('forgets expired tickets when issuing', async () => {
    let now = 0;
    const store = new InMemorySeatTicketStore();
    const tickets = new SeatTickets(store, { now: () => now, lifetimeMs: 10 });
    await tickets.issue('north');
    now = 50;
    await tickets.issue('south');
    expect(store.size).toBe(1);
  });
});
