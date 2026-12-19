# Release process and migrations

For the public chronological changelog, see the
[complete version history](/version-history).

## v1.0.9 (prerelease)

Additive release. No migration is needed.

### Match results

`/match-results` decides when a hosted match counts: bind a room to its locked
match and opening, replay the finished recording with the product's rules
(`verifyMatch`), gate settlement on a verified result (`requireVerifiedMatch`,
`MatchResults`), and hand results over with retries (`ResultSubmitter`).
Spectator captures can be read at any step. See [match results](/match-results).

### Speech providers and narration

`/speech-providers` adds an HTTP speech synthesis provider and a browser speech
provider. `/narration` finalizes narration text, synthesizes it through a chain
of providers with fallback, and caches the audio (`runNarrationPipeline`). See
[narration](/narration).

### Ambient lines

`/ambient-lines` draws topics, generates, batches and stores short lines for a
speaker, and serves lines a listener has not heard yet
(`pickUnseenAmbientLine`). See [ambient lines](/ambient-lines).

### Teammate chat in decisions

`/decision` adds teammate chat: format a table transcript, ask a model for
short replies from AI teammates (`askChatReplies`), avoid repeated lines, and
re-plan after a teammate speaks (`teammateChatSelector`). See
[candidate decisions](/decision).

### Decision timing, replay steps and idle hints

The engine adds `DecisionStopwatch` and `summarizeDecisionTimes` for how long
seats take to decide, and `groupReplaySteps` / `replayStepAtFrame` to group
replay frames into readable steps. `/room-host` adds `createIdleHints` to nudge
a seat that has been idle. See [decision timing](/mechanisms/decision-timing).

## v1.0.8

Additive release. No migration is needed.

### Turn rooms

`/room-host` adds `openTurnRoom`, which hosts a turn-based match on the session
kernel: one transition at a time, store before send, the room's own moves, and
AI choices for seats no player controls until a player must decide. It also adds
`SeatTickets` for single-use seat tickets and `assertSeatOwners`. See
[turn rooms](/room-host).

### Teammate support in decisions

`/decision` adds `answerSupportRequest`, `collectSupport`, `supportSelector` and
`describeSupport`, so a seat can ask teammates to provide a condition before it
acts and choose between a plan that relies on it and one that does not. See
[teammate support](/decision#teammate-support).

### Scenario scoring in decisions

`/decision` adds `scoreAcrossScenarios` and `scenarioCandidates`: score
shortlisted plans in several weighted futures with a product scorer and pick
the best weighted total, with each future's score exposed as a
`scenario:<id>` estimate. See [scenario scoring](/decision#scenario-scoring).

### Statuses and conditions

`/statuses` adds `StatusCatalog` for timed effects, stacking keywords and
persistent badges (who granted what, how strong, how long, how grants stack and
expire), trigger queries over held statuses, `evaluateCondition` and
`validateCondition` for data-driven conditions, `pickVariant` for choosing
content by condition, and `resolveStatusAwards`. Every operation is a pure
function over JSON grants. See [statuses and conditions](/mechanisms/statuses).

## v1.0.7

Additive release. No migration is needed.

### Candidate decisions

`/decision` splits an AI decision into a product-owned candidate generator and
a selector. Rule selectors (`firstCandidate`, `highestScore`,
`weightedEstimates`, `seededPick`), a `modelSelector` and `selectInOrder` are
included, and `decide` always falls back to the first legal candidate.
`fromDecisionPipeline` binds a pipeline to a seat, so `ControlSourceKind` gains
`'decision-pipeline'`. See [candidate decisions](/decision).

### Reasoning providers

`/reasoning-providers` adds OpenAI-compatible chat completions and Ollama
providers that implement `ExperienceReasoningProvider`. The reasoning
`completed` event may now carry optional `usage`.

### Contributions and Shapley values

The engine adds `ContributionLedger` for crediting effects from a provider to a
beneficiary by stage and metric, and `shapleyValues` for exact per-player
shares of a cooperative result (up to `SHAPLEY_MAX_PLAYERS`, 16). See
[contributions and Shapley values](/mechanisms/contributions).

## v1.0.6

Hosted games can opt into request and WebSocket checks via `/transport-guards`
and limit concurrent generation using `/d1-guards`. See the README for the
required database schema and host integration. Existing callers keep their
current behavior until the host enables these checks.

### Rollback controls and recording prefixes

`RollbackTimeline` now folds zero-tick host controls with late gameplay inputs
in one bounded transactional history. It exports actual reducer results and a
pre-open-control checkpoint for snapshot transfer without double application.
Input-only callers retain their previous behavior. Replay v1.8 adds explicit
live-prefix completion and historical segment positions; v1.0–v1.7 remain readable,
and ordinary host controls still emit v1.7. TypeScript, Python transport validation,
schema, and the canonical prefix fixture agree.

### Dice mechanism

The TypeScript engine adds `defineDie`, `standardDie`, and `rollDie` for a
single ordered face-list model. Numeric or string values may repeat while
face ids remain unique. Standard D4/D6/D8/D10/D12/D20 presets use the same
model. Each roll consumes exactly one caller-owned RNG sample, preserving
session counter and draw order; existing `roll(seed, eventKey)` is unchanged.
See [deterministic randomness](/mechanisms/randomness) for the contract.

## Earlier integration provenance

The local-main merge `1957358580609e27d78c829c5936e184f2bd41f5`
preserves both histories and changes only `.graph` claim metadata relative to
the reviewed extension `65d5fa590c0ab1801dc1b1659b4bc29ceaaab536`.
Its commit message incorrectly calls local merge `f6cb5ee` an ancestor of
release candidate `c48271c`; the precise content and ancestry checks are:

- `f6cb5ee` and implementation `92e79a7` have identical non-`.graph` trees.
  The local merge introduced no additional business changes.
- `92e79a7934a6ff2b7de0c9a837fa4a5da6f5e028` is an ancestor of
  `c48271c2c492e6d2aa184e1d99aaf60b377c6ca6`.
- That candidate and official squash
  `a2e15ab59935bd07499d6a251f096af0bdbad4c8` share the complete tree
  `9778c0d7cd80b9fddb63516f692f6e3a1c485116`.
- Later local-main commits through `6fbf4d1` change only claim metadata.
  The official release therefore already includes the local implementation,
  including its room-agent isolation fixes.

These checks were run independently with successful exit codes. The merge
requires no runtime or package changes. The archive built from `65d5fa5` is an
**unpublished extension candidate**, not a published release; its SHA-256 remains
`9502af3baa2a9560ac0581edabbb3804e29e02df95c98f0fbc21a9ef0fb4f9fc`.
This note corrects the merge message without rewriting that history.

## v1.0.5

Patch release prepared September 1, 2026. It closes the gap that left every
run unsigned: the crypto, the wire reservation, and the verifier already
existed, but no client could attach a signature.

- `SessionClient.useSubmissionSigning()` signs each submission with a
  caller-supplied `sign(preimage)` callback and the seat roster. The SDK never
  handles private keys.
- Tick envelopes may carry `signingPosition` — the episode-local `cursor` and
  `tick` the signature preimage commits to. A host that rebases revisions
  across a multi-level run exposes a wire revision that is **not** the recorded
  cursor or tick, so a client signing the wire revision produces signatures
  that verify on the first level and fail on every later one. Clients refuse to
  sign when no position is available rather than guessing.
- Chain state survives attach/resume via `createSubmissionChainState()`, and
  signed bytes are cached per submission id so an exact retry re-sends them
  instead of double-advancing the chain.
- `transcriptToReplayArtifact` carries `seatKeys`/`signaturePolicy` and signed
  submission rows, so a lifted transcript can prove signing.

Existing artifacts and hosts are unaffected: every added field is optional and
omitting `signingPosition` leaves envelopes byte-identical.

## v1.0.4

Patch release prepared August 31, 2026. It adds product-neutral provider
profiles for experiences that may run in cloud, local, or hybrid environments.

- `@yugao-gaos/gaos-sdk/experience-providers` defines operational contracts
  for reasoning, speech recognition, speech synthesis, live worlds, and replay
  video.
- Profiles contain only ordered provider IDs. Products retain ownership of
  credentials, transports, prompts, UI, recordings, and failover policy.
- The package continues to include the v1.0.2 adaptive speech-input surface and
  all v1 room-agent runtime behavior.

### Migration to v1.0.4

Existing callers need no code change. Products that need a China-local or
museum-local runtime can define a profile and supply concrete adapters without
forking their room-agent logic.

## v1.0.2

Patch release prepared August 30, 2026. It adds a browser-safe, transport-
neutral adaptive speech boundary primitive for hands-free room agents.

- `@yugao-gaos/gaos-sdk/speech-input` emits push-to-talk-compatible
  `segment_start` and `segment_end` events from PCM16 or level frames.
- Products choose release duration and thresholds. A distinct assistant-
  playback onset gate suppresses ordinary speaker echo while retaining
  deliberate barge-in.
- Segment cancellation preserves noise calibration; reset clears it. No audio
  or transcript content is retained by the SDK.

### Migration to v1.0.2

Existing callers need no code change. Hands-free products can replace local
RMS timers with `AdaptiveSpeechSegmenter` and map its events into their voice
transport. Push-to-talk products can continue to produce the same boundaries
directly.

## v1.0.1

Patch release prepared August 30, 2026. It keeps all v1.0 contracts compatible
and adds durable, product-selected handling for speech that resumes after a
local final-transcript boundary.

- Correlated active-run supersession can choose `replace` or `append` input
  semantics. Append mode carries the predecessor's unconsumed final text into
  the replacement's atomically admitted input.
- Complete restatements are de-duplicated, optional length bounds retain the
  newest fragment, and exact retries reproduce the same durable input.
- A waiting-for-input transition that wins the cancellation race remains
  authoritative and receives the new input as its next answer, without
  inheriting prior answer text.
- The existing progress ladder, checkpoint seeding, provider cancellation,
  stale-output fencing, and recovery fixes developed after v1.0.0 are included.

### Migration to v1.0.1

Update TypeScript and Python pins to `v1.0.1`. Existing callers need no code
change. Hands-free voice products may opt into fragment carry-forward only when
their own interaction state knows the interrupted input was not consumed:

```ts
supersession: {
  runId: activeRun.id,
  checkpoint,
  inputPolicy: { mode: 'append', maxLength: 2_000 },
}
```

Omit `inputPolicy` (or use `replace`) for a correction. Omit supersession for an
ordinary new turn.

## v1.0.0

Release candidate refreshed August 29, 2026. v1.0 freezes the complete
product-neutral SDK after the v0.26 release and includes all subsequently
implemented work: RFC-017
portal-aware pathfinding, RFC-018 unified sessions, RFC-019 unified actor
control sources, benchmark resource reporting, and the 1.0 quality and
architecture gates, plus RFC-020 unified command effects and RFC-021 in-room
agent contracts, and RFC-022 durable room-agent runs. No separate v0.27 or
v0.29 package was published.

- Normal, guided, autonomous, watched, and benchmark play share one
  `create/attach → observe/act → finalize → close` session lifecycle.
- Product-owned create and attach routes can adopt an existing durable binding
  without a redundant request, in both TypeScript and Python.
- Portal-aware layout neighbors reuse ordinary deterministic pathfinding while
  preserving authoritative transit planning and commit.
- Behavior-tree, human-input, and agent-input sources converge on the same
  validated action path without conflating actors, seats, controllers, or
  transports.
- One authoritative command classifier distinguishes reducer-backed
  interactions from collected intents; accepted intents freeze their
  canonical action and interactions preserve the open window.
- The new `./room-agent` and `./room-interaction` surfaces support several
  explicitly addressed room agents, speech-only guides, versioned rules and
  mechanisms, privacy-bounded messages/events, services, committed watchers,
  deterministic audience polls, and optional actor/seat-bound action proposals
  without weakening ordinary command authority.
- The additive `./room-agent-runtime` surface handles final-text routing,
  authenticated disclosure, channel-partitioned transcript persistence and
  provider cancellation, one room-global speech lane, captions, operational
  events, and reconnect behind host adapters.
- The same runtime supports durable streamed runs with atomic input admission,
  ordered event journals, truthful progress, checkpoints, continuation,
  cooperative cancellation, persisted deadlines, replay, and crash recovery.
- The additive `./presentation-cues` surface carries ordered, idempotent
  product effects to browser and native renderers with acknowledgements,
  bounded replay repair, and emergency interruption.
- `gaos.replay` v1.4 preserves interactions in order for recovery and
  independent verification.
- Benchmark bundles carry token, cost, timing, and provider data under the
  explicit `selfReportedObservations` trust label.
- Reviewed API reports, coverage floors, mutation tests, cross-runtime
  deterministic-math checks, and install-from-archive smoke tests guard the
  frozen surface.
- Historical `gaos.replay` v1.0–v1.3, signatures, schemas, verifier-kit identities, and
  independent-verification semantics retain their documented interpretation.

### Migration to v1.0.0

Update TypeScript and Python pins to `v1.0.0`. The deprecated v0.12 neutral-core
aliases are removed:

| Removed name | Use instead |
|---|---|
| `GridSubmittedAction` | `SubmittedAction` |
| `GridActionDefinition` | `ActionDefinition` |
| `solveGridLevel` | `solveLevel` |
| `enumerateGridActions` | `enumerateActions` |
| `GridSolveResult` | `SolveResult` |
| `GridSolverOptions` | `SolverOptions` |
| `recheckGridTranscript` | `recheckTranscript` |
| `GridRecheckResult` | `RecheckResult` |
| `GridTranscriptAction` | `TranscriptAction` |
| `GridTranscriptHeader` | `TranscriptHeader` |

The required solo `status` field and optional sequential `activeSeat` sugar
remain supported because they are part of the frozen replay and session
compatibility boundary. The deprecated resource-budget helpers remain
available for now; new products should use product-defined resource
transactions and `aiActionLimitExceeded`.

## Unpublished v0.27 scope

This additive scope was incorporated into v1.0.0 rather than published as a
separate package. It implements RFC-017 and RFC-018: portal-aware pathfinding
and a unified live-session lifecycle.

- `withPortalNeighbors` composes eligible portal destinations into ordinary
  breadth-first layout traversal without moving authoritative transit
  mutation into pathfinding.
- `SessionClient` adds generic attach and finalize operations, client-backed
  session handles, canonical attachment receipts, and independent
  receipt-chain verification.
- `runSession` is the common paced or unpaced agent loop for normal, guided,
  autonomous, watched, and headless execution.
- `runBenchmark` can create or attach each episode through the common session
  runner while preserving existing adapters, canonical ordering, bounded
  parallelism, checkpoints, scoring, packing, and verification.

All changes are additive. Existing session client methods, benchmark adapters,
completed-episode checkpoints, bundles, and replay formats retain their
interpretation.

## v0.26.0

Released July 29, 2026. This is the coordinated breaking rename and
product-boundary release for the Game-Agent Open Standard. It does not change
the interpretation of `gaos.replay` v1.0–v1.3.

- The TypeScript package is now `@yugao-gaos/gaos-sdk`.
- The Python distribution is now `gaos-sdk`, imported as `gaos_sdk`.
- The hosted transport identifier is `gaos.ticks` v1. Its envelope, cursor,
  retry, and simultaneous-intent behavior are unchanged.
- Standalone contract identities use the `gaos.*` namespace and published JSON
  Schemas use the canonical
  `https://yugao-gaos.github.io/GAOS-SDK/schemas/` domain.
- The package root and `./client` export a browser-safe, product-neutral
  `SessionClient`. Python supplies matching synchronous and asynchronous
  generic clients.
- Arena/Zonoid typed clients, matchmaking, convenience endpoints, and
  Gymnasium-style environments have moved to the Zonoid product repository.
- Public entry points are documented explicitly and automated architecture
  checks reject internal barrel imports, cycles, product leakage, and Node
  built-ins in browser-safe surfaces.

### Migration from v0.25

Update the TypeScript dependency:

```diff
- "@yugao-gaos/turn-based-grid-sdk": "git+https://github.com/yugao-gaos/GAOS-SDK.git#v0.25.0"
+ "@yugao-gaos/gaos-sdk": "git+https://github.com/yugao-gaos/GAOS-SDK.git#v0.26.0"
```

Update Python packaging and imports:

```diff
- from agilabs_arena import ArenaClient
+ from gaos_sdk import SessionClient
```

`SessionClient` deliberately treats observations and commands as opaque.
Zonoid integrations that need the removed `ArenaClient`, `AsyncArenaClient`,
or `ArenaEnv` should depend on Zonoid's `@agilabs/arena-adapter` or
`zonoid-gaos-adapter` package instead; the Python import is `zonoid_gaos`.

Hosts and clients must replace `agilabs.ticks` with `gaos.ticks`. Producers and
consumers of standalone schemas must likewise replace `agilabs.*` schema
identities with their `gaos.*` equivalents. Do not rewrite historical replay
artifacts: the supported `gaos.replay` formats and their cryptographic
interpretation are unchanged.

The repository URL is now
`https://github.com/yugao-gaos/GAOS-SDK`. GitHub redirects the former repository
URL, but release manifests and new dependency pins should use the canonical
location.

## v0.25.0

RFC-016 adds product-owned historical verifier kits without changing
`gaos.replay` v1.0–v1.3 or the existing local adapter workflow.

- `gaos verifier pack`, `inspect`, and `fetch` provide explicit product export,
  read-only inspection, verified retrieval, and atomic offline caching.
- `gaos.verifier-kit.v1` uses canonical regular-file-only tar bytes and a
  whole-kit SHA-256 identity.
- `gaos.verifier-reference.v1` carries digest, size, media type, and untrusted
  mirror hints in the namespaced `gaos.verifier` replay extension.
- Resolver facts keep retrieval, integrity, independent authorization, and
  restricted execution separate.
- The reference container runner requires a digest-pinned image, disables
  networking, inherits no host environment, uses read-only mounts/root, and
  enforces resource bounds.
- TypeScript and Python validate and inspect the shared manifest and reference
  contracts.

## v0.24.0

Released July 27, 2026. This release includes the RFC-014 interoperability and
dynamic-control milestone and implements RFC-015: deterministic
bounded-parallel benchmark execution and resume, reproducible portable bundles,
independent replay/score verification, qualified research metrics, and a
neutral dual-database leaderboard starter.

### Migration from v0.22

All APIs are additive. Existing `LeaderboardEntry` fields retain their v0.22
meaning; expanded independent facts require `gaos.leaderboard-entry.v2`.
Benchmark verification requires a manifest obtained independently of the
submitted artifact. See [verifiable benchmark publication](/benchmark-publication).

## RFC-014 compatibility milestone

This milestone was incorporated into the official v0.24.0 artifact; no separate
v0.23.0 package was released. It implements RFC-014: executable host
conformance, host/engine authority guides, portable presentation clients,
authenticated controller epochs, signature v2, and product-supplied external
trust verification.

Existing fixed-roster sessions, replay v1.0–v1.3, and
`gaos.submission.ed25519.v1` are unchanged. Dynamic controller evidence opts
into `gaos.submission.ed25519.v2` and its new artifact identity. See
[interoperability and dynamic-control evidence](/interoperability).

## v0.22.0

Released July 27, 2026. This release implements RFC-013: portable
host and presentation boundaries, auditable controller epochs, formal game and
policy descriptors, and neutral benchmark manifest planning.

### Migration from v0.21

All new TypeScript APIs are additive. Existing fixed-roster sessions and
`gaos.replay` v1.0–v1.3 artifacts retain their existing interpretation.
`SeatControlLedger` is a separate authority schedule in this stage; it does not
upgrade or reinterpret `gaos.submission.ed25519.v1` evidence.

See [ecosystem bridges and benchmark contracts](/ecosystem-bridges) and the
[versioned roadmap](/roadmap). RFC-014 and RFC-015 ship together in v0.24.

## v0.21.0

Released July 26, 2026. This release implements RFC-011 A1/A2 and RFC-012
§§1–7: durable checkpoint/restore/compaction for long-running kernels, the
reference prediction client and host adapter, explicit tick deadlines, fixed
seat guidance, improved diagnostics, and portable evidence for sessions that
end without a win or loss.

[View the v0.21.0 release on GitHub →](https://github.com/yugao-gaos/GAOS-SDK/releases/tag/v0.21.0)

### Migration from v0.20

- `SessionView.status` and replay results add `ended`. Exhaustive switches need
  a new arm. An ended replay level has `stars: null`.
- New replay artifacts emit `gaos.replay` v1.3. Existing v1.0, unsigned v1.1,
  and signed v1.2 artifacts remain accepted with their original rules.
- Stale cursor validation precedes game-owned legality checks. Reducer
  rejection is `IntentCollectionError('illegal_command', ...)` and preserves
  the thrown value as `cause`.
- `checkpoint()` and `rehydrateKernelFromCheckpoint()` preserve reducer and
  protocol state across restarts. `compact()` additionally requires an exact
  durable checkpoint confirmation and access to complete canonical history;
  checkpoint recovery does not replace the full replay evidence log.
- Snapshot requests older than `retentionFloor()` return
  `resync_required`; clients must request a current snapshot.
- The new `PredictionSession` reconciles authoritative deltas and replays
  remaining optimistic commands in enqueue order. Gaps, missing patch bases,
  and digest failures require resync.
- The new `./session-host` reference adapter serializes
  prepare → persist → commit → publish, queues failed publication for retry,
  and includes a reusable event-store conformance kit.
- `nextDeadline()` returns the next tick-bounded participation deadline.
  Declared seats remain fixed; occupancy, reconnect, driver assignment, and
  spectators remain product/host concerns.

See [sessions and integrity](/session-and-integrity) and
[portable replay](/mechanisms/replay) for the complete contracts. The
subsequent v0.22 foundation is recorded in
[RFC-013](/rfcs/rfc-013-ecosystem-bridges-and-benchmark-tooling).

## v0.20.0

Released July 26, 2026. This release completes the resolved implementation
scope of [RFC-010](/rfcs/rfc-010-submission-signatures-and-interest), including
the Arena and TabletopLabs migration findings. Its central result is portable,
signed run evidence that a third party can verify offline with a pinned
historical adapter, without trusting the host or a GAOS-operated service.
It provides the independently checkable evidence layer behind GAOS's
Game-as-a-Benchmark positioning.

[View the v0.20.0 release on GitHub →](https://github.com/yugao-gaos/GAOS-SDK/releases/tag/v0.20.0)

### Migration from v0.19

Observation delivery uses one mandatory v2 envelope. `ObservationDelta.codec`
is `'v2'`; bodies may be `patch`, `snapshot`, or `unchanged`, so clients should
pass envelopes through `applyObservationDelta`.

Patch computation is a delivery policy, not a wire-version choice. The default
`patchStrategy: 'adaptive'` requires a patch to win by `minReduction` (default
**4×**). After repeated unsafe, over-bound, or uneconomic probes, its per-scope
circuit breaker doubles from `patchBackoffTicks` (default **8**) up to
`maxPatchBackoffTicks` (default **32**), then performs a half-open probe.
Products that prefer predictable snapshot CPU can set
`patchStrategy: 'never'`; envelopes remain v2 and still use `snapshot` or
`unchanged` bodies.

The patch walker now abandons operation and canonical-byte bounds during the
walk, reuses the already cached canonical view for its size decision, and does
not clone a snapshot on a successful patch. Derived seat and interest views
use copy-on-write references inside prepared drafts; public observations and
snapshot bodies remain isolated copies.

Transport compression remains recommended for snapshot-heavy traffic. In the
synthetic benchmark, zlib level 1 compresses a 500-entity snapshot from 38,420
to 3,839 bytes in about 0.10 ms/seat; level 6 reaches 3,361 bytes but costs
about 0.57 ms/seat. These synchronous zlib figures expose the CPU trade and are
not a substitute for measuring the product's actual WebSocket stack.

Durable `SessionEvent.kind` also adds `interest` and `seat-signature`; exhaustive
switches need arms for enabled RFC-010 lanes. A patch is an observation body,
not a durable session-event kind. This is an intentional pre-1.0 source/wire
break, accepted because Arena and TabletopLabs are early integrations and can
migrate without a compatibility period.

- `gaos.replay` v1.2 assigns cryptographic meaning to the reserved integrity
  slots: canonical Ed25519 submission envelopes, roster-bound per-seat
  SHA-256 chains, per-seat periodic signing tiers, and durable
  `seat-signature` checkpoints;
- replay results separate deterministic `ok` from signature state and expose
  the adoption verdicts `trusted`, `unverifiable`, and `rejected`; unsigned
  v1.0/v1.1 artifacts remain valid and report `unverifiable`;
- trusted verification independently reconstructs signed commands and timeout
  actions through the pinned semantic adapter; missing mappings are
  `unverifiable`, while mismatches are `rejected`;
- tick-bounded timeout policy uses
  `{ mode: 'ticks', windowTicks: N }` and fixes timeout position at
  `windowRef + N`; wall-clock fairness remains outside the artifact. Unsigned
  sessions retain the v0.19 opaque timeout-policy reservation;
- TypeScript uses async WebCrypto signing plus synchronous pure-JS
  verification; the zero-dependency Python package signs and verifies the same
  published complete-preimage vectors;
- `gaos verify <artifact> --adapter <module>` and Python `gaos-verify` compose
  pinned product replay with signature facts completely offline;
- signed kernel sessions declare `seatKeys` and
  `signaturePolicy: { scheme: 'gaos.submission.ed25519.v1' }`, preserve exact
  command/cursor material for accepted and rejected submissions, and record
  periodic heads through `prepareSeatSignature`;
- the session hot path caches canonical seat views, reuses their bytes for
  unchanged checks and digests, snapshots each view once, and clones the heavy
  prepared-delta graph once while preserving distinct published array shells.
- client-declared interest is ordered per `(seat, scopeId)`, structurally
  constrained inside the partitioned view, tier-2 signed, replayed, and
  delivered with omission metadata;
- observation codec v2 is the default and emits safe bounded JSON patches with
  mandatory snapshot fallback and digest-checked reconstruction;
- reducer legality runs before durable ingest, invalid views are typed/fail
  fast, action `payload` round-trips through replay, repair envelopes declare
  their origin, and play-all-level run composition is explicit;
- generic infrastructure accepts the minimal `SessionView`; existing
  action-oriented reducers keep `TickView`, while non-grid observations supply
  replay counters through `replayMetrics` instead of manufacturing a HUD;
- seat-local chooser/dialogue navigation is explicitly host/UI state, while
  confirmation enters the deterministic kernel as an ordinary SDK action;
- `awaitingSeats`, resolved duplicate receipts, `sessionHeaderFor`, and
  event-array rehydration remove loops reported by both production hosts.

## v0.19.0

Released July 25, 2026. Tagged `v0.19.0` (annotated, pointing at `5ddd404`).
**This is the migration baseline; pin the tag.** See RFC-009 §4 for the pin
rule and the contract freeze that holds while both consumer migrations are in
flight.

This release adds the optional authoritative session and integrity layer:

- `./session` prepared transitions enforce persist-before-publish ordering;
- reducer drafts have explicit fork, discard, and retirement ownership;
- accepted partial-window intents and receipts survive crash rehydration;
- `finalizeRunReplay` composes ordered level transcripts with derived seeds,
  global record numbering, aggregate totals, and run-terminal validation;
- observation deltas carry applied submission acknowledgements in canonical
  reducer order for prediction reconciliation;
- rejection advances carry durable per-seat rejection identities at a
  transition watermark without inventing a gameplay revision; snapshots can
  replay missed notices after crash/reconnect, and accepted submission IDs
  remain permanently non-reusable;
- replay v1.1 preserves grouped reducer calls plus timeout, extension, and
  commitment-mismatch audit records while retaining v1.0 parsing;
- the pre-tag API and wire vocabulary is `prepareTimeout`, `TimeoutInput`,
  `timeoutId`, record/event kind `timeout`, and resolution cause `timeout`;
- TypeScript and Python pin canonical object-key ordering to Unicode code
  points, share the JavaScript-safe integer domain, and enforce the same
  strict replay object/null semantics;
- `dmath-1` supplies deterministic trigonometry and rounding, frozen for the
  first time by the v0.19 tag with independent-oracle and cross-runtime
  evidence;
- `gaos.commit.sha256.v1` supplies context-bound commit–reveal verification
  with complete cross-language byte vectors;
- replay recheck results add non-fatal `diagnostics`, including verified and
  redacted commitment mismatches; mismatch identities and chronology are
  checked, `ok` is reserved for replay consistency, and consumers apply their
  own policy to diagnostics;
- v1.1 audit records are explicitly advisory host attestation, not a
  leaderboard trust signal; strict-schema slots are reserved for RFC-010's
  additive v1.2 `seatKeys`, `clientTime`, periodic signature, policy,
  signature, and chain fields;
- session construction requires an explicit
  `hostTime: (() => number) | 'none'` choice. Clocked events carry advisory
  UTC epoch milliseconds; `'none'` keeps timestamp-free transcripts valid.
  Replay projection is opt-in and verification ignores it;
- `abort()` is idempotent after an explicit or automatic abort; it still
  rejects committed and foreign prepared transitions;
- session `AdvanceSummary` adds non-fatal `warnings`, currently used to
  surface live commitment-salt reuse.

The [sessions and integrity guide](/session-and-integrity) normatively defines
the host's prepare → persist → commit → publish order, event-id idempotency,
crash recovery, and reducer-state ownership callbacks.

Migration note: `finalizeRunReplay` requires each source level transcript to
record its already-derived level seed with `seedPolicy: 'explicit'`.
Transcripts using `gaos.run-level-seed.v1` directly are rejected.
Hosts migrating kernel construction must also choose a `hostTime` policy.
Existing timestamp-free persisted events remain rehydratable under any
`hostTime` policy.

See [sessions and integrity](/session-and-integrity).

## v0.18.0

Released July 24, 2026.

This is a breaking terminology and ownership cleanup:

- the SDK simulation boundary is a tick;
- existing settlement resolution steps run within a tick;
- turn scheduling remains entirely product-owned;
- the generic wire contract uses tick-native fields;
- agent environment steps advance exactly one tick; and
- product-controlled frame skipping was removed from the SDK.

## v0.17.0

Released July 24, 2026.

The v0.17 line begins by making replay evidence portable across products:

- `gaos.replay` v1 defines one self-identifying JSONL header/action envelope
  for single-level sessions and ordered multi-level runs;
- headers pin game and reducer-adapter versions, explicit per-level seeds,
  level definitions/results, action permutations, visibility, and totals;
- canonical serialization, strict parsing, transport validation, and
  whole-run reducer recheck are SDK-owned;
- a packaged JSON Schema and shared golden JSONL fixture make the decoded
  contract independently testable;
- the zero-dependency Python package now parses, validates, and canonically
  serializes the same replay bytes;
- `transcriptToReplayArtifact` lifts existing single-level SDK transcripts;
- `GAOS_REPLAY_MANIFEST_FORMAT` fills creator-platform
  `results.replayFormat` declarations without another product-specific spec;
  and
- the public capability map and onboarding now cover card-only, hidden-role,
  square/hex/graph, multi-board, and hybrid games instead of presenting GAOS
  as a grid-only toolkit; and
- six browser-playable examples span card, puzzle, hex, graph, hybrid, and
  real-time scheduled game loops.

## v0.16.0

The complete next-version batch is implemented. This release adds RFC-005
portals and the appendix's high-frequency and multi-agent accommodations:

- `planPortalTransits` and `commitPortalTransits` provide bounded,
  mutation-free planning and atomic commit across boards and zones;
- portal groups, footprints, bidirectional edges, multi-hop traversal, cycle
  detection, pass caps, capacity claims, and all-fail or priority contention
  have deterministic ordering and structured failures;
- `AgentEnvironment` supports frame skip and emits transcript v1.2 with every
  applied tick;
- `MultiAgentEnvironment` collects seat-redacted policies, applies canonical
  simultaneous batches through `applyIntents`, and records per-seat rewards
  and outcomes in one replayable transcript;
- protocol participation windows map sequential or simultaneous engine
  participation onto the existing intent collector; and
- information revelations, team-ranked outcomes, seat lifecycle guidance,
  sparse tick transcripts, rollback re-simulation, digests, deterministic time
  and id guidance, and spectator/hidden-lockstep boundaries are documented.

All v0.12 names remain deprecated aliases. Their scheduled removal is the
separate v1.0 compatibility boundary.

## v0.15.0

RFC-004 introduces collection and card-composition primitives:

- ordered, bag, and sparse slotted zones with immutable definitions, atomic
  plan/commit transfers, post-commit arrivals, deterministic shuffle/draw, and
  round-robin or batch dealing;
- deck, hand, queue, bag, slot-row, and discard configuration presets;
- layered keyword resolution, deterministic response priority and LIFO unwind,
  bounded declarative target enumeration, explicit durations and phases, and
  structured deck/squad validation;
- optional `targets` actions and transcript replay support; and
- priority resource-claim arbitration for contested drafts and capacity.

## v0.14.0

The engine now supports deterministic multi-seat and imperfect-information
games without changing the v0.13 single-seat path:

- reducers may implement `viewFor(state, seat)`, while `deriveSeatView`
  supplies conventional zone and board-fog redaction;
- zone identity and order have independent visibility policies, hidden order
  is canonicalized, and `assertNoInformationLeak` checks hidden-state
  permutations against observation streams;
- `TurnView` adds `participation`, ranked multi-seat `outcome`, and conventional
  `zones`; actions add an optional `seat`;
- `TurnOrderState` and immutable helpers cover rotations, reversals, skips,
  extra turns, elimination, and deterministic reordering;
- `findPatterns` detects maximal runs and relative motifs on a `BoardLayout`;
- lockstep helpers canonicalize tick/seat inputs, re-simulate from snapshots,
  process optional empty ticks, and create state digests;
- replay actions add `seat` and `tick`, replay headers identify full or
  seat-scoped visibility, and tick gaps can advance scheduled systems; and
- `AgentEnvironment` is seat-aware, terminates on decided outcomes, and emits
  transcript v1.1 with redacted initial and per-action observations.

### v0.13 to v0.14 migration

All changes are additive. Existing reducers that implement only `view` and
existing views that expose `status` continue to work.

- Add `viewFor` only when a seat must receive less than the full view.
- Set `AgentEnvironmentOptions.seat` to activate seat-scoped observations and
  hosted-seat submission checks.
- Use `participation` for new sequential or simultaneous games; `activeSeat`
  remains compatibility sugar.
- Continue using `status` for solo results. Add `outcome` when a game needs a
  ranked result across seats.
- Agent transcript consumers should accept version 1.1 before reading its
  observation snapshots.
- A missing replay-header visibility remains equivalent to `full`; missing
  action ticks preserve ordinary array-order replay.

## v0.13.0

The engine core now uses genre-neutral contracts and supports heterogeneous
board layouts:

- `TurnReducer`, `SubmittedAction`, `ActionDefinition`, and `TurnView` replace
  the old `Grid*` core names;
- `solveLevel`, `enumerateActions`, and `recheckTranscript` are the neutral
  solver and replay entry points;
- `LocationRef` and `locationKey` provide stable cross-container addressing;
- `BoardLayout` ships square, axial-hex, and directed-graph implementations
  with generic path, reachability, line-of-sight, and field helpers;
- `resolveKeyedMoves` supports arbitrary coordinate types and occupied-cell
  sets, while `resolveMoves` remains the square-grid convenience API; and
- submitted actions and agent tools accept optional `boardId` and `zoneId`
  addressing.

All v0.12 names remain as deprecated aliases with identical runtime behavior.
They are scheduled for removal in v1.0.

### v0.12 to v0.13 migration

| Deprecated v0.12 name | Preferred v0.13 name |
|---|---|
| `GridReducer` | `TurnReducer` |
| `GridSubmittedAction` | `SubmittedAction` |
| `GridActionDefinition` | `ActionDefinition` |
| `GridTurnView` | `TurnView` |
| `solveGridLevel` | `solveLevel` |
| `enumerateGridActions` | `enumerateActions` |
| `GridSolveResult` | `SolveResult` |
| `GridSolverOptions` | `SolverOptions` |
| `recheckGridTranscript` | `recheckTranscript` |
| `GridRecheckResult` | `RecheckResult` |
| `GridTranscriptAction` | `TranscriptAction` |
| `GridTranscriptHeader` | `TranscriptHeader` |

Existing imports continue to compile. New views should put spatial targeting in
`TurnView.grid`; the deprecated `GridTurnView` continues to accept the v0.12
flat `hud.targetableCells` and `hud.actionTargeting` fields. Its compatibility
view also accepts an existing product-owned `grid` payload of any shape.

## Release process

TypeScript and Python distributions share one semantic version. Before a
release, follow the complete [quality and release gates](/quality). Update both
`package.json` and `python/pyproject.toml`, then run:

```sh
npm ci
npm run typecheck
npm run test:coverage
npm run test:mutation
npm run build

python3 -m pip install build -e "python[dev]"
python3 -m pytest python/tests --cov=gaos_sdk --cov-branch --cov-fail-under=65
python3 -m build python
```

Commit the version change separately and push it. Create and push an annotated
tag whose name is `v` followed by that version, such as `v1.0.0`, then create a
GitHub **draft** release for that tag.

Run the **Publish SDK release** workflow with the draft tag. It:

1. validates coverage and mutation testing before publishing anything;
2. validates the TypeScript SDK and publishes it to GitHub Packages;
3. validates and builds the Python SDK;
4. smoke-tests the installable archives; and
5. attaches the npm tarball, Python wheel, and Python source distribution and
   publishes the validated GitHub release.

GitHub Packages uses the repository's `GITHUB_TOKEN`; no long-lived npm token
is required. Package consumers authenticate with a token that has
`read:packages` access.
