# Match results

`@yugao-gaos/gaos-sdk/match-results` decides when a hosted match counts. A
room's own word is not enough: the service that keeps results replays the
match with the product's rules before anything is recorded or paid out.

The module gathers the parts that every hosted game with results repeats:

1. **Binding.** When a room opens, it is bound to one locked match with its
   seat owners and the digest of its opening state.
2. **Verification.** When the match ends, the room hands over its recording.
   It is replayed from the bound opening; the final state must reach an
   outcome and match the digest the room claimed. A spectator-safe replay can
   be captured on the way.
3. **Recording.** Only a verified result is stored, and storing it again is a
   no-op.
4. **Settlement gate.** Nothing settles before a verified result exists.
5. **Hand-over.** The room retries a failed hand-over on a timer and never
   repeats one that landed.

Rules, rewards, and storage stay in the product. The SDK calls the product's
replay functions and talks to storage through two small interfaces. This is
about results between a room and the service behind it; the in-engine
[turn settlement](/settlement) cascade is a separate mechanism.

## Replaying a match

A `MatchReplayer` is the product's rules as the verifier needs them. Every
function must be deterministic.

```ts
import {
  MatchResults,
  tickStep,
  type MatchReplayer,
} from '@yugao-gaos/gaos-sdk/match-results';

const replayer: MatchReplayer<Recording, MatchState, SubmittedAction, 'won' | 'lost', Summary> = {
  open: (recording) => newMatch(recording.options, recording.rulesVersion), // throw to reject
  step: tickStep(reducer),               // or (state, input, index) => nextState
  outcome: (state) => state.result,      // undefined while the match runs
  spectator: (state) => publicView(state),
  spectatorEvents: (state, previous) => state.events.slice(previous?.events.length ?? 0),
  observer: () => summaryCollector(),    // optional product facts
};
```

The recording only has to carry `inputs` and `finalDigest`; products may add
fields such as options or a rules version for `open` to read.

`verifyMatch(binding, recording, replayer)` returns a verdict and never
throws for a bad recording. It rejects a recording when:

- `inputs` is not an array, `finalDigest` is empty, or there are more inputs
  than `maxInputs`;
- the rebuilt opening does not match the bound opening digest;
- the rules refuse an input, or an input follows the end of the match;
- the replay never reaches an outcome;
- the final digest differs from the room's claim.

Digests default to `matchDigest(state)`, a SHA-256 hex digest built on the
engine's `stateDigest`. Pass `digest` on the replayer when the room uses its
own canonical serialization; the same function is used for the opening and
the final state.

### Spectator replays

When the replayer has a `spectator` projection, verification captures one
frame per state: frame 0 is the opening, frame `n` follows input `n - 1`.
Each frame stores only the top-level fields that changed, the fields that
disappeared, and the new public events. `spectatorViewAt(replay, frame)`
rebuilds the full view at a frame, so a viewer can play a finished match
without running its rules. The projection is the information boundary: put
nothing in it that a spectator may not see.

### Product facts

`observer(opening, recording)` creates a fresh `MatchObserver` for every
verification. Its `step` sees each replayed input with the states before and
after it and the spectator frame; its `finish` returns details (a highlight, a
per-player summary) that are stored with the result.

## Binding, verifying, and settling

```ts
const results = new MatchResults(store, replayer, { maxInputs: 10_000 });

// When the room opens:
await results.bind({
  matchId, roomId,
  owners: { north: playerA, south: playerB },
  seats: ['north', 'east', 'south', 'west'],
  opening: newMatch(options, rulesVersion),
});

// When the room hands over its recording:
const verified = await results.finish(matchId, roomId, recording);

// Before granting anything:
await results.settle(matchId, async ({ result, seat }) => grant(seat, result), {
  player: requestingPlayer,
  accept: (result) => result.outcome === 'won',
});
```

`bind` checks the seat owners with `assertSeatOwners` from
[turn rooms](/room-host) and stores only the opening digest. Binding again
with the same room, owners, and opening returns the stored binding; any other
values throw `binding-conflict`.

`finish` verifies against the stored binding and stores the result. A repeat
with the same final state returns the stored result. `verify` replays without
storing. `settle` and the standalone `requireVerifiedMatch(store, matchId)`
refuse until a verified result exists, then check that the requesting player
owned a seat and that the product's `accept` condition holds.

Refusals throw `MatchResultError` with a `code` and a `retryable` flag:

| Code | Retryable | Meaning |
|---|---|---|
| `invalid-binding` | no | An id or the seat owners are invalid. |
| `binding-conflict` | no | The match is bound to another room, roster, or opening. |
| `unbound` | yes | The match has no binding yet. |
| `room-mismatch` | no | Another room is bound to the match. |
| `rejected` | no | The recording failed verification; `reasons` says why. |
| `result-conflict` | no | A different verified result is already stored. |
| `unverified` | yes | Nothing may settle yet. |
| `not-seated` | no | The player had no seat in the match. |
| `not-accepted` | no | The result does not meet the product's condition. |

## Storage

`MatchResultStore` keeps bindings and results. Both writes are
insert-if-absent: they leave an existing row unchanged and return what is
stored, so the service can tell a repeat from a conflict.

```ts
interface MatchResultStore<TOutcome, TDetails> {
  bind(binding: MatchBinding): Promise<MatchBinding>;
  binding(matchId: string): Promise<MatchBinding | undefined>;
  record(result: VerifiedMatch<TOutcome, TDetails>): Promise<VerifiedMatch<TOutcome, TDetails>>;
  result(matchId: string): Promise<VerifiedMatch<TOutcome, TDetails> | undefined>;
}
```

Over SQL, each write is an `INSERT ... ON CONFLICT DO NOTHING` followed by a
read in the same batch. Large spectator replays can go to object storage with
the row keeping a reference. `InMemoryMatchResultStore` is the reference
implementation used in tests.

Settlement that grants rewards should key its own writes on the match and
player so that a repeated `settle` changes nothing; the gate only decides
whether settlement may start.

## Handing results over from the room

`ResultSubmitter` runs one hand-over until it lands. Use one key per call the
room makes, for example `bind` when it opens and `finish` when the match ends.

```ts
const finish = new ResultSubmitter({
  key: 'finish',
  store: submissions,                                 // SubmissionStore, e.g. room storage
  submit: () => service.finish(matchId, roomId, recording),
  schedule: (at) => storage.setAlarm(at),             // call run() again at `at`
  retry: { initialDelayMs: 30_000, factor: 2, maxDelayMs: 15 * 60_000 },
});

await finish.run(); // also from the alarm handler and after a restart
```

- A success is stored with its receipt; later calls return it with
  `repeated: true` and never submit again.
- A failure stores the attempt count and error, schedules the next attempt
  with `retryDelay`, and returns `retrying`.
- An error whose `retryable` is `false`, such as a rejected recording, or
  reaching `maxAttempts`, marks the hand-over `failed` and stops retrying.
  Pass `isPermanent` to classify errors differently.
- Concurrent `run()` calls on one instance share one attempt.

The receiving side must still be idempotent, because a response can be lost
after the result was stored; `MatchResults.finish` is.

## What stays in the product

- The rules, the opening state, and what counts as an outcome.
- Which matches may produce results at all (test scenarios, practice modes).
- Rewards, balances, and any settlement policy beyond the gate.
- Database tables and migrations, and where spectator replays are kept.
- Compression and delivery of spectator replays to viewers.
