# Ticks and lockstep

A tick is the SDK's deterministic simulation boundary. Products own scheduling
and higher-level concepts such as player turns, phases, and rounds.

## Participation and outcomes

`TickView.participation` explicitly distinguishes:

```ts
{ mode: 'sequential', activeSeat: 'north' }
{ mode: 'simultaneous', seats: ['north', 'south'] }
```

Multi-seat games may report `outcome: { kind: 'ongoing' }` or a decided
ranking. Rankings use ascending rank and may include a per-seat score; tied
seats share a rank.

## Deterministic lockstep

`LockstepInput` groups authored actions by integer tick and seat.
`canonicalizeLockstepInputs` orders groups by tick and then by lexical seat id,
while preserving the action order inside each group. `resimulate` starts from
a supplied rollback snapshot and applies that canonical stream:

```ts
const state = resimulate(reducer, rollbackSnapshot, inputs, {
  applyEmptyTick: (state, tick) => advanceScheduledSystems(state, tick),
});
```

Canonical `TickReducer` implementations receive an empty input batch for each
missing tick. The `applyEmptyTick` option supports older action-at-a-time
reducers. A supplied action may omit `seat` and receive its group seat; a
conflicting seat is rejected. Every canonical input at one tick is committed
as one batch.

`stateDigest(state)` provides a compact deterministic FNV-1a digest over JSON
by default. For authoritative networking, provide a canonical serializer that
sorts unordered maps and excludes presentation-only data. Compare digests only
between compatible reducer, content, serializer, and numeric-runtime versions.

Time is input: wall clocks, frame duration, and scheduler timing must not alter
reducer state unless converted to an explicit tick action or deterministic
state value. Mint ids from deterministic counters or seeded streams, not
process randomness. Avoid engine-dependent transcendental floating-point math
in cross-runtime lockstep, or quantize its result before it reaches state.

## Bounded rollback history

`RollbackTimeline` owns retained input identities, snapshots, tick advancement,
and correction for late network input. It uses `canonicalizeLockstepInputs`
and `resimulate`, so replay and live correction share the same reducer fold.
Products supply complete state capture/restore (including queues, rule state,
allocation and RNG), and may use persistent COW snapshot handles.

```ts
const timeline = new RollbackTimeline({
  state,
  reducer,
  initialTick: state.tick,
  maxRollbackTicks: 60,
  capture: (state) => captureState(state),
  restore: (state, snapshot) => restoreState(state, snapshot),
});
const result = timeline.submit({
  id: submissionId, sequence: authoredSequence, tick, seat, actions,
});
if (result.status === 'resync_required') requestFullSnapshot();
timeline.advanceThrough(tick); // inclusive; the timeline owns every live tick
```

`restore` returns the restored reducer state. It may mutate and return the same
object or return a new immutable state. Captured snapshots remain valid until
`release`; snapshot cleanup must not throw. Reducer exceptions restore both
runtime and timeline state, including mutations before tick advancement.

Envelope `id` is stable within a seat; retries must be identical after canonical
JSON encoding. `sequence` records authored order within one seat and tick,
independent of delivery order. The timeline orders groups by tick, seat,
sequence, then id before calling the existing canonicalizer, which preserves
that order within a seat. Actions inside one envelope retain their authored
order. This does not change legacy `LockstepInput` or replay ordering: adapters
must preserve their recorded sequence when migrating old input logs.

Late input within the retention window triggers correction immediately. Older
input returns `resync_required`; input beyond `maxFutureTicks` (default 60)
throws. The retention floor advances automatically to keep at most
`maxRollbackTicks` previous ticks (default 60), plus the current restore point.
Call `reset(nextTick, restoredState)` after a full authoritative snapshot, and
`dispose()` when the timeline is no longer needed. Do not advance or mutate the
live reducer state outside the timeline between its ticks; submit scheduled
work as reducer input instead.

## Controls within the rollback timeline

Supply `sessionId` and the same `applyHostControlTransition` reducer used by
session/replay adapters to enable controls. `submitControl({ actorId, controlId,
control, tick, sequence })` records a stable actor/id identity. An identical retry
is a duplicate; changed content is rejected. At the current open tick, controls
apply immediately without advancing gameplay. Future controls wait for their
tick. Late controls or inputs restore the pre-control snapshot and refold every
following closed tick and the current open controls as one transaction.

Controls run before gameplay inputs, ordered by tick, actor id, authored sequence,
then control id. Their callback receives the pinned session id, actor/id, tick and
gameplay cursor. `initialCursor` defaults to zero independently of `initialTick`;
`cursor` counts resolved gameplay ticks. Control-enabled timelines require replay
metrics and reject folds after a terminal state. Input-only timelines retain their
existing reducer requirements.

`records()` returns detached derived resolution/control results in fold order,
including open-tick controls. Results come from the reducer after each step;
late correction replaces the retained tail. `controls()`, `inputs()`, snapshots,
and derived records share the bounded retention horizon. Archive records before
they are pruned if a complete recording is required. An archive stores this SDK
output; it must not independently reorder or simulate it.

For snapshot transfer, `checkpoint(serialize)` temporarily reads the snapshot
**before** current-open controls and returns detached structured-cloneable
`{ state, nextTick, cursor, sessionId, inputs, controls }`. The pending histories
contain only current/future entries. Restore the serialized state, construct a
new timeline with `initialTick: checkpoint.nextTick`,
`initialCursor: checkpoint.cursor` and the matching session id, then submit the
pending controls and inputs. This applies current-open controls exactly once.
Do not pair the already-controlled live state with pending controls. The serializer
must not advance the timeline; its returned value must support structured cloning.
`reset(nextTick, state, cursor)` clears all history and establishes a new restore
point, while `dispose()` releases retained snapshots and history.
