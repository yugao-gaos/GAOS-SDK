# Turn rooms

`@yugao-gaos/gaos-sdk/room-host` hosts one match of a turn-based game on top
of the session kernel and its host lane. It gathers what every hosted table
otherwise writes for itself:

- one transition at a time, so the room always knows which state a move produced;
- storing every change before sending it, and never turning a failed send into
  a failed command (a seat that misses a change asks for a snapshot);
- refusing a command sent for another seat than the connection's own;
- the room's own moves, the game master's side of the table: an opponent's
  turn, a scripted phase change, opening the next act;
- filling seats that no player controls with AI choices until a player has to
  decide;
- resuming from the stored event log after the host restarts.

Rules stay in the product. Sockets, storage, and accounts stay in the host.

## Opening a room

```ts
import { openTurnRoom, seatCommand } from '@yugao-gaos/gaos-sdk/room-host';

const room = await openTurnRoom({
  sessionId: 'table-42',
  game: { id: 'my-game', version: '3', adapter: { id: 'table', version: '1' } },
  levelId: 'opening',
  level: options,
  seed,
  seats: ['east', 'north', 'south', 'west'],
  playerSeats: ['north', 'south'], // east and west are played by the room
  rules: {
    init: (level, seed) => newMatch(level, seed),
    apply: (state, seat, command) => play(state, seat, command), // throw to refuse
    nextHostMove: (state) => (state.phase === 'resolve' ? { type: 'resolve' } : undefined),
    applyHostMove: (state, move) => play(state, null, move),
    pendingSeats: (state) => state.waitingFor,
    chooseFor: (state, seat) => pickMove(state, seat),
    isOver: (state) => state.result !== undefined,
    view: (state) => publicView(state),
    viewFor: (state, seat) => seatView(state, seat),
  },
  store,                     // TurnRoomStore: event log plus session header
  publish: (deltas) => send(deltas),
});

await room.submit('north', seatCommand(room, 'north', submissionId, command));
```

After an accepted command the room makes its own moves and the AI seats'
moves until `pendingSeats` names only player seats, `chooseFor` returns
nothing, or `isOver` is true. `rules.isAiSeat(state, seat)` replaces the
default (seats not in `playerSeats`) when control can change during a match,
for example when a player hands a seat to the AI.

Set `autoAdvance: false` and call `room.advance()` yourself to drive the room
from an alarm or a queue, and `maxStepsPerAdvance` to bound one call. The
idempotency keys of room moves and AI commands default to `room:<revision>` and
`ai:<revision>`; `hostMoveId` and `aiSubmissionId` keep an existing format.

`room.transcript()` returns the accepted events for replay verification; see
[match results](/match-results) for binding a room to a match and verifying
its result.
`room.state()` is the room's own state, hidden information included: never
send it to a player.

## Seats and tickets

`assertSeatOwners(owners, seats)` checks that each player owns at most one
seat at the table, and `seatOf(owners, player)` finds a player's seat.

`SeatTickets` issues short-lived, single-use tickets that admit one connection
to one seat. Only a SHA-256 digest is stored. A ticket issued with
`issue(seat, player)` is only accepted together with that player's identity,
so a leaked ticket alone admits nobody.

```ts
const tickets = new SeatTickets(ticketStore, { lifetimeMs: 5 * 60_000 });
const { ticket } = await tickets.issue(seatOf(owners, player)!, player);
// later, on connect:
const seat = await tickets.redeem(ticketFromUrl, verifiedPlayer);
```

`SeatTicketStore.take` must remove the ticket it returns, so a ticket admits
once. `InMemorySeatTicketStore` is the reference implementation; a durable host
can implement the same three methods over a table.

## Idle hints

`createIdleHints` watches the decision one seat is being asked to make and,
once that seat has been idle for a while, hands the product one hint for that
decision. It only reads: it never submits a command and never touches the
room. It has no DOM dependency, so the product decides what counts as activity
and how the hint is shown.

```ts
import { createIdleHints } from '@yugao-gaos/gaos-sdk/room-host';

const hints = createIdleHints({
  seat: 'north',
  read: (seat) => view.waitingFor.includes(seat)
    ? { key: view.promptId, message: () => hintFor(view, seat) }
    : undefined,
  onHint: (hint) => showHint(hint.message),
  onClear: () => hideHint(),
  idleMs: 25_000,                         // default
  suspended: () => document.hidden,       // optional
});

addEventListener('pointerdown', () => hints.activity());
// later
hints.cancel();
```

- The wait starts at the first check that sees a decision, after
  `activity()`, and whenever the decision `key` changes.
- Each decision key gets at most one hint. Activity hides it without bringing
  it back for the same decision; a new key, no decision, or `suspended()`
  returning true hides it and waits again.
- When `message()` returns nothing, the next check tries again.
- `cancel()` stops the timer, hides the hint, and makes later calls do nothing.
- Checks run every `checkEveryMs` (500 ms by default) through `setInterval`.
  Pass `now` and `schedule` to drive it from another clock or timer, or
  `schedule: false` to call `hints.check()` yourself.

Fixed-rate rooms keep using `SessionKernelHost` directly; see
[authoritative sessions](/session-and-integrity) and
[real-time games](/high-frequency).
