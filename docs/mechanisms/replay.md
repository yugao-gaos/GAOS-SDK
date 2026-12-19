# Portable replay and verification

Replay v1.7 adds `host-control-transition` for authenticated non-player host
principals. It preserves `actorId` separately from gameplay seats and requires
result metrics. Supply `ReplaySemanticAdapter.applyHostControlTransition` to
the same `createReplayLevelCursor` or `recheckReplayArtifact` path; no separate
playback loop is needed. Seat control records remain valid in v1.6 and later.
Host principal identities are recorded assertions, not signature evidence.

`gaos.replay` v1 is the SDK-owned evidence envelope for a deterministic game
session or ordered multi-level run. Arena, creator platforms, local
evaluators, and third-party benchmark tools can exchange one self-identifying
JSONL artifact instead of defining platform-specific wrappers around the same
SDK transcript.

The first line is a `ReplayHeader`. A v1.0 stream follows it with individual
`ReplayAction` lines. A v1.1 stream may instead contain grouped
`resolution`, `timeout`, `extension`, `checkpoint`, and `commit-mismatch`
records. A v1.2 stream uses the same grouped shape and assigns cryptographic
meaning to the reserved roster, submission-chain, and `seat-signature` fields.
It also records signed tier-2 `interest` declarations. Product actions may
carry an opaque JSON `payload`, which survives projection and recheck.
A v1.3 stream retains those semantics and adds the terminal level result
`ended` for sessions that complete without claiming a win or loss.
A v1.4 stream additionally records reducer-backed `interaction` commands in
their original order relative to resolutions and audit records.
A v1.5 stream supports declared system actions outside the permutation.
A v1.6 stream adds `control-transition` records, which call the historical
`applyControlTransition` adapter without advancing the gameplay cursor.

```jsonl
{"format":"gaos.replay","formatVersion":"1.0","game":{"adapter":{"id":"creator/demo/reducer","version":"commit:abc123"},"id":"creator/demo","version":"1.0.0"},"kind":"header","levels":[{"id":"intro","index":0,"level":{"goal":3},"result":{"actionsUsed":2,"stars":3,"status":"won"},"seed":2654435731}],"perm":[0,1],"seed":42,"seedPolicy":"gaos.run-level-seed.v1","sessionId":"run-42","totals":{"totalActionsUsed":2,"totalStars":3}}
{"canonicalId":"Action 1","kind":"action","levelIndex":0,"n":0,"wireId":"Action 1"}
{"canonicalId":"Action 2","index":2,"kind":"action","levelIndex":0,"n":1,"wireId":"Action 2"}
```

Property order is not semantic. `serializeReplayJsonl` emits canonical JSON
whose object keys are ordered lexicographically by Unicode code point (not
UTF-16 code unit), with one trailing newline. JSON numbers must be finite,
and every integer-valued number must be within the JavaScript-safe range in
both implementations. Unpaired surrogates are rejected. The resulting exact
artifact is suitable for hashing, signing, and object storage.

## Header contract

The header pins everything shared tooling needs before reducer execution:

- `format` and `formatVersion`: producers emit `1.3` for action/intent-only
  sessions, `1.4` for interactions, `1.5` for used system actions, and `1.6`
  for seat controls, `1.7` for host controls, and `1.8` for live prefixes;
  validators retain the historical v1.0–v1.7 rules;
- a stable game id/version and historical adapter id/version;
- the run seed and either explicit seeds or
  `gaos.run-level-seed.v1` derivation;
- the default wire-to-canonical action permutation;
- an ordered level list with an explicit seed, self-contained level
  definition, recorded result, and optional content version;
- aggregate stars and action usage;
- optional transcript visibility and JSON extension objects.

Adapter identity is intentionally separate from game identity. A game release
can keep the same content id while selecting the exact reducer implementation
needed to recheck an old result. The SDK does not download or execute adapters;
the verifier supplies a trusted registry callback.

[RFC-016](/rfcs/rfc-016-product-owned-verifier-kits) adds the v0.25
distribution path for that product-owned code. A product explicitly exports
and packs its historical reducer and semantic adapter into a content-addressed
verifier kit. GAOS standardizes the manifest, digest, resolver, cache, and
restricted runner; it does not own, infer, or automatically publish the
product's rules. A replay-carried kit location improves discovery but cannot
authorize its own verifier.

Every level stores its seed even when the run uses
`gaos.run-level-seed.v1`. This makes a segment independently inspectable while
letting validation detect a seed that disagrees with the declared derivation.

Level results use `playing`, `won`, `lost`, or, in v1.3 and later, `ended`.
`ended` means the deterministic session lifecycle finished without a
win/loss classification and requires `stars: null`. `totalStars` remains
defined only for a won run. Older format versions reject `ended`; no existing
artifact is reinterpreted.

## Creating and transporting an artifact

For playback, `createReplayLevelCursor(artifact, levelIndex, reducer, options)`
exposes the exact ordered fold used by `recheckReplayArtifact`. Options accept
the historical `semanticAdapter` and an optional caller-owned `initialState`.
The reducer must be resolved from the recorded identity, with its declared
math implementation configured just as it is for verification. The cursor
copies the artifact before execution:

```ts
const cursor = createReplayLevelCursor(artifact, 0, historicalReducer, {
  semanticAdapter: historicalAdapter,
});
let next = cursor.next();
while (!next.done) {
  render(next.value.state); // state is owned by this simulation; do not mutate it
  next = cursor.next();
}
if (!next.value.check.ok) throw new Error(next.value.check.problems.join('; '));
```

Each yielded step includes its record, current gameplay cursor, and tick.
Interactions and controls retain their own positions even at the same tick;
audit records also remain ordered. Commitment/reveal verification shares the
same accumulated state as full recheck. A rejected fold finishes with a failed
check; it must not continue playback. These checks are computation facts, not
an adoption verdict: call `recheckReplayArtifact` for signature and semantic
evidence. A partial cursor does not claim a terminal result.

To seek backward, discard the old cursor, restore the full initial state,
then create another cursor with that state and advance to the desired record
position. Never reuse a partly advanced state as a new cursor's initial state:
its commitment ledger and cursor would describe a different history. This lets
a mutable product keep one renderer-owned World without implementing another
input, interaction, or control replay loop.

Control records carry canonical JSON and optional result metadata from the
kernel. They are not part of the gameplay submission signature chain. Even
with valid signed gameplay, an artifact containing controls remains
`unverifiable` with a control-provenance diagnostic. Canonical checks detect
inconsistent bytes and replay detects inconsistent outcomes; neither proves
who authored an otherwise self-consistent unsigned control.

```ts
import {
  GAOS_REPLAY_MANIFEST_FORMAT,
  createReplayArtifact,
  parseReplayJsonl,
  serializeReplayJsonl,
} from '@yugao-gaos/gaos-sdk/engine';

const artifact = createReplayArtifact({
  sessionId: 'run-42',
  game: {
    id: 'creator/demo',
    version: '1.0.0',
    adapter: { id: 'creator/demo/reducer', version: 'commit:abc123' },
  },
  seed: 42,
  perm: [0, 1],
  levels: [{
    id: 'intro',
    version: 3,
    level: { goal: 3 },
    result: { status: 'won', stars: 3, actionsUsed: 2 },
  }],
  actions: [
    { n: 0, levelIndex: 0, wireId: 'Action 1', canonicalId: 'Action 1' },
    { n: 1, levelIndex: 0, wireId: 'Action 2', canonicalId: 'Action 2', index: 2 },
  ],
});

const stored = serializeReplayJsonl(artifact);
const restored = parseReplayJsonl(stored);
```

`GAOS_REPLAY_MANIFEST_FORMAT` is the portable declaration for a host manifest:

```ts
results: {
  schema: 'creator.demo.result/v1',
  replayFormat: GAOS_REPLAY_MANIFEST_FORMAT,
}
```

It declares MIME `application/vnd.gaos.replay+jsonl`, extension
`gaos-replay.jsonl`, and `compressed: false`. A host may gzip transport or
storage, but decompression must recover the canonical JSONL bytes.

The npm archive includes the decoded-artifact
[`gaos.replay` v1 JSON Schema](https://github.com/yugao-gaos/GAOS-SDK/blob/main/schemas/gaos.replay-v1.schema.json).
The repository also carries a canonical JSONL fixture used by both language
test suites, so independent implementations can verify byte-for-byte output.

Python uses the same transport contract without adding runtime dependencies:

```python
from gaos_sdk import parse_replay_jsonl, serialize_replay_jsonl

artifact = parse_replay_jsonl(stored)
assert serialize_replay_jsonl(artifact) == stored
```

Python owns parsing, transport validation, seed derivation, canonical
serialization, Ed25519 signing/verification, and per-seat chain checking.
Python `verify_replay` composes those facts with a product callback; TypeScript
`recheckReplayArtifact` invokes the pinned reducer registry directly.

## Whole-run recheck

`recheckReplayArtifact` validates the envelope and checks every level. Legacy
action streams use `recheckTranscript`; v1.1 resolution records invoke
`advance` or `applyIntents` exactly once with the complete recorded input
group. Commitment reveals are recomputed before reducer execution. The product
supplies only a trusted adapter registry:

```ts
const checked = recheckReplayArtifact(
  artifact,
  ({ game }) => reducerRegistry.get(
    `${game.adapter.id}@${game.adapter.version}`,
  ),
  {
    semanticAdapterForLevel: ({ game }) =>
      semanticRegistry.get(`${game.adapter.id}@${game.adapter.version}`),
  },
);

if (!checked.ok) console.error(checked.problems);
if (checked.verdict !== 'trusted') {
  console.error(checked.signatures.problems, checked.semantics.problems);
}
```

`checked.ok` reports demonstrated validation or simulation failures and stays
orthogonal to authentication. `checked.signatures.state` is `signed`,
`partial`, or `unsigned`. `checked.verdict` composes both into `trusted`,
`unverifiable`, or `rejected`; scoring authorities can require `trusted`
without making unsigned friendly games defective.
For signed artifacts, `checked.semantics` additionally proves the historical
adapter maps each canonical command to the recorded action. A missing mapping
is `unavailable`/`unverifiable`; a mismatch is `failed`/`rejected`.
`checked.diagnostics` reports evidence that is intentionally non-fatal, such
as a verified commitment mismatch, a redacted mismatch whose reveal is
unavailable for independent recomputation, or salt reuse across commitments.
Mismatch audit records must still occur before the successful reveal at the
open tick and may not reuse a participant's rejection submission identity.
Repeated identical bad reveals under fresh identities are permitted.

The v1.1 `timeout` and `commit-mismatch` lanes remain advisory host attestation,
not authenticated third-party evidence. Their checks detect inconsistent
records, implementation mistakes, corruption, and simple tampering, but a
host can still fabricate, reattribute, or delete a plausible audit story.
`checked.ok` means replay consistency; it does not prove that audit records
are true. Leaderboard admission and other trust decisions must not depend on
unauthenticated v1.1 audit records. In v1.2 and v1.3, RFC-010 authenticates submitted
commit/reveal material with Ed25519 and binds all chained submissions per seat.
This closes host-only fabrication and reattribution of signed mismatch
material. In ticks mode the signed stream can also constrain timeout position.
The exact policy is `{ mode: 'ticks', windowTicks: N }`; timeout records use
`timeoutPolicyRef: 'header.timeoutPolicy'` and occur at `windowRef + N`.
The historical adapter's pure `timeoutToAction` mapping must independently
reproduce each recorded system input.
Wall-clock earliness remains outside artifact verification, and turns-mode
position checks necessarily degrade.

Checkpoint digests and optional replay-record `hostTime` values are advisory
reconciliation evidence. `hostTime` is never reducer input or signature
preimage material, and replay verification ignores it. The portable
verifier cannot reconstruct a host's seat-specific `viewFor` projection, so
it preserves checkpoint records but does not treat their digest as an
authentication primitive.

To keep v1.2 additive under the strict schema, v1.1 reserved and still
round-trips
`seatKeys`, signature and timeout policies, `clientTime`, submission
chain/signature fields, and the periodic `seat-signature` record carrier.
The v1.1 verifier deliberately assigns them no cryptographic meaning. The
v1.2/v1.3 verifier requires canonical padded Base64, a fixed scheme, complete
chain metadata, mandatory signed `clientTime`, roster-bound genesis, and the
declared per-seat periodic tier.

Run the complete check offline:

```sh
gaos verify run.gaos-replay.jsonl --adapter ./historical-adapter.mjs
gaos-verify run.gaos-replay.jsonl --adapter ./historical_adapter.py
```

See [trust and verification](/trust-and-verification) for client/host/scoring
adoption, threat limits, and adapter contracts.

The checker verifies global action numbering and level ordering, per-level seed
policy, each recorded terminal result, and aggregate totals. Problems are
prefixed with the level index/id so a multi-level run can be diagnosed without
splitting the evidence file.

## Existing transcript compatibility

The reducer-level `TranscriptHeader` and `TranscriptAction` contracts remain
the core single-level inputs. `transcriptToReplayArtifact` wraps them without
changing their seed, visibility, permutation, ticks, targeting, or action
numbers:

```ts
const portable = transcriptToReplayArtifact(header, actions, {
  game: gameAndAdapterRef,
  levelId: 'intro',
  levelVersion: 3,
});
```

Action rows may carry the RFC-010 material a signed transcript already holds
(`submissionId`, `canonicalCommand`, `cursor`, `clientTime`, `prevChainHash`,
`sig`). Pass `seatKeys` and `signaturePolicy` alongside them, or the converted
artifact keeps no roster and can never resolve to anything but `unsigned`:

```ts
const signed = transcriptToReplayArtifact(header, actions, {
  game: gameAndAdapterRef,
  levelId: 'intro',
  seatKeys,
  signaturePolicy: { scheme: 'gaos.submission.ed25519.v1' },
});
```

Arena's existing run header maps directly:

| Arena run field | `gaos.replay` field |
| --- | --- |
| `sessionId`, `seed`, `perm` | same header fields |
| `levels[i]` | `levels[i].level` |
| derived `runLevelSeed(seed, i)` | explicit `levels[i].seed` plus derived seed policy |
| `results[i]` | `levels[i].result` |
| `totalStars`, `totalSteps` | `totals.totalStars`, `totals.totalActionsUsed` |
| action `levelIndex` | action `levelIndex` |

Creator platforms can use the manifest constant above and emit the identical
envelope from their sessions. Shared tooling then resolves the declared
adapter and verifies either producer with the same parse/recheck path.

## Reducer-level transcript inputs

`recheckTranscript` verifies an action-label permutation, re-simulates
canonical actions through a deterministic reducer, and compares the recorded
terminal summary with the replayed result.

## Transcript inputs

The header records the level, seed, wire-to-canonical permutation, final status,
stars, action count, and optional transcript visibility. Visibility is `full`
or `seat:<id>`; omission retains full-view compatibility. Each action records
both its externally visible wire id and canonical reducer id plus optional
coordinates, index, `boardId`, `zoneId`, `seat`, a declarative `targets`
tuple, or non-negative integer
`tick`.

```ts
const result = recheckTranscript(reducer, header, transcriptActions);
if (!result.ok) console.error(result.problems);
```

Action labels must use the exact one-based form `Action N`. For each entry, the
checker parses both labels and verifies:

```text
header.perm[wireNumber - 1] === canonicalNumber - 1
```

A bad mapping is reported but does not prevent canonical re-simulation, allowing
one pass to reveal both permutation and outcome problems.

## Re-simulation

The checker initializes the reducer with the recorded level and seed, then
submits canonical actions in array order. Optional `x`, `y`, `index`, `boardId`,
`zoneId`, `seat`, and `targets` fields are copied when present. The first rejected action stops
replay and adds its number, id, and error message to the problem list.

Ticks must be monotonic. Omitted ticks continue the preceding tick, starting
at zero. Pass `applyEmptyTick` as the fourth argument when scheduled product
systems must advance through gaps:

```ts
recheckTranscript(reducer, header, actions, {
  applyEmptyTick: (state, tick) => advanceScheduledSystems(state, tick),
});
```

Without that callback, an empty tick is an identity step.

After replay it compares:

- status;
- stars, normalizing absent values to `null`; and
- deterministic `actionsUsed`, supplied by `reducer.replayMetrics(state)` or,
  for compatibility `TickView` reducers, by `view.hud.actionsUsed`.

The returned `replayed` summary is available whether verification succeeds or
fails.

## What it does not verify

This helper does not authenticate a transcript, check session ownership,
compare every intermediate event or seat-scoped observation, or prove that the
recorded level definition has not changed. Products
should version or hash content and use server-side signatures when those
properties matter.

## Per-level run seeds

`runLevelSeed(sessionSeed, levelIndex)` derives a deterministic unsigned 32-bit
seed for each level in a multi-level run. Level indices are zero-based. Keep
their ordering stable; inserting a level changes the derived seeds of later
levels unless the product stores an explicit level identity mapping.

## Compatibility rule

A transcript is replayable only with compatible reducer logic, content, action
ids, and randomness. Version those together. Verification should select the
historical adapter before calling this helper rather than replaying old data
through current rules.

## Zonoid example

When a Zonoid scored session finishes, the server stores the level version,
seed, action-label permutation, canonical action log, and terminal summary.
Before a result reaches the official benchmark, Zonoid selects the matching
universal reducer and re-simulates the transcript with this SDK helper. A
desync, rejected action, altered permutation, or forged star count is reported
instead of being accepted as a leaderboard result.

<figure class="mechanism-video">
  <video controls muted playsinline preload="metadata" poster="/mechanisms/replay-poster.jpg" aria-label="Focused Zonoid deterministic replay demo board recording">
    <source src="/mechanisms/replay.mp4" type="video/mp4">
    Your browser does not support embedded video.
  </video>
  <figcaption>Zonoid Story Level 1: the same seed and solver-verified 19-action solution runs twice to completion, producing an identical final state.</figcaption>
</figure>

## Recording a live prefix

A recording can stop while the game is still playing. Replay v1.8 represents this
explicitly on the final level with `completion: { kind: 'prefix', tick, cursor }`
and `result.status: 'playing'`. Supply the actual stars and action count. This
closes the recording at its current open gameplay position, including any controls
already applied at that position; it does not end the game or synthesize a control.
An empty prefix serializes as a header-only JSONL document; its explicit completion
preserves `records: []` when parsed, without a synthetic tick or control.
Only the final level may be a prefix, and it must have a grouped `records` stream
(which may be empty). Records may not exceed the declared completion position.
Full recheck requires the resulting tick, cursor and metrics to match exactly.
The result certifies only that recorded prefix, not an eventual game outcome.

For a segment beginning after tick zero, pin the initial state and gameplay
cursor in the level payload and provide
`ReplaySemanticAdapter.initialPosition(state, level) => ({ tick, cursor })`.
This receives the inner level payload, not its envelope. The historical adapter
must derive this position from its pinned level/state, never from the first
record. The default remains tick/cursor zero. Both playback and full recheck use
the same position contract. Per-control results remain genuine reducer results,
including `playing` after a control at the final open tick.

`createReplayArtifact` selects v1.8 only for an explicit prefix. Ordinary host
controls still emit v1.7 (`GAOS_REPLAY_HOST_CONTROL_FORMAT_VERSION`), and all older
versions keep their historical rules. The TypeScript and Python parsers share a
canonical v1.8 prefix fixture and version-gated schema. Python checks the wire
contract; reducer execution and completion-position verification remain in the
TypeScript engine.

## Grouping frames into steps

One action often lands as several verified frames: a seat moves, attacks, the
attack hits and damage is dealt. `groupReplaySteps(frames, options)` merges
consecutive frames into steps for a replay viewer and writes a "who does what"
line for each step. The SDK reads no event type of its own; the product says
which event types are actions, who acted and how to name them.

```ts
import { groupReplaySteps, replayStepAtFrame, replayStepsOf } from '@yugao-gaos/gaos-sdk/engine';

const steps = groupReplaySteps(frames, {
  actionTypes: ['move', 'attack'],          // every other event is an effect
  actorOf: (event) => event.seat,
  nameOf: (seat) => seatNames[seat] ?? seat,
  describe: (event) => event.type,          // optional
});
// [{ firstFrame: 1, lastFrame: 4, actors: ['north'], actions: [...], line: 'North · move, attack' }, ...]

replayStepsOf(steps, 'north');   // indexes of the steps north acted in
replayStepAtFrame(steps, 3);     // index of the step that holds frame 3
```

- A frame with no action events joins the current step as its effects.
- A frame whose actions all belong to actions already in the current step
  joins it too, so simultaneous actions of several seats share one step. Any
  other action starts a new step.
- Actions are told apart by actor by default. Pass `actionKeyOf` (for example
  a command id) to keep two consecutive actions of one actor apart.
- Frames before the first action form a step with no actors and an empty line.
- Every frame belongs to exactly one step, in frame order. `formatLine`
  replaces the default `names · descriptions` line, and `typeOf` reads an
  event type other than a string `type` property.

Frames can be any objects with an `events` array, such as presentation frames
or the per-transition events a product keeps alongside a verified replay.
Grouping is presentation only: it never changes the artifact or its recheck.
