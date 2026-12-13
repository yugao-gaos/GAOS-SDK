# Game-Agent Open Standard (GAOS)

**Build games that become verifiable benchmarks.**

The GAOS SDK implements the open Game-Agent Open Standard for
**Game-as-a-Benchmark**: one deterministic game contract for human play, agent
evaluation, authoritative sessions, and independent verification of exact
runs.

[Documentation](https://yugao-gaos.github.io/GAOS-SDK/) ·
[Playable demos](https://yugao-gaos.github.io/GAOS-SDK/demos/) ·
[v1.0 release notes](docs/releases.md#v100) ·
[Discord](https://discord.gg/vdvUgcqPU)

| For game developers | For benchmark builders |
|---|---|
| Compose deterministic mechanisms once, then use the same rules for people, agents, multiplayer, and replay. | Turn interactive play into versioned evaluation with structured actions and portable evidence of each result. |

## What GAOS provides

- **One product reducer.** Your `TickReducer` drives renderers, agent
  environments, authoritative sessions, solvers, and replay checks.
- **Agent-ready play.** Models and CLI agents receive structured observations
  and concrete legal actions instead of automating a UI.
- **Verifiable exact runs.** `gaos.replay` records canonical inputs, results,
  seat signatures, and hash chains. Verification re-simulates the recorded run
  without re-running the model or trusting the original host.
- **Reusable infrastructure.** Boards, graphs, zones, hidden information,
  deterministic settlement, sessions, reconnect evidence, and benchmark
  publication remain product-neutral.

The product owns its reducer, semantic adapter, content, scoring meaning,
hosting, and publication policy. GAOS standardizes the contracts and evidence
around them.

## Install

```sh
npm install 'git+https://github.com/yugao-gaos/GAOS-SDK.git#v1.0.1'
```

Use the narrowest package surface:

- package root or `./client` — product-neutral hosted sessions, attach/finalize,
  and unified session handles
- `./engine` — mechanisms, reducers, agents, solvers, and replay
- `./session` — authoritative transitions and evidence capture
- `./protocol` — product-neutral tick envelopes
- `./control` — behavior-tree, human-input, and agent-input control sources
- `./room-agent` and `./room-interaction` — conversational presences plus
  privacy-bounded room messages, services, watchers, and audience polls
- `./room-agent-runtime` — final-text routing, durable channel transcripts and
  streamed runs, progress, continuation, interruption, speech arbitration,
  captions, and reconnect state
- `./presentation-cues` — ordered, idempotent host-to-renderer commands with
  replay repair and emergency interruption
- `./agent` and `./agent-cli` — the common session runner, model drivers, and
  MCP-capable CLIs
- Python — hosted evaluation and replay exchange

[Build your first reducer →](docs/quickstart.md)

## The v1.0 standard boundary

v1.0 freezes the product-neutral GAOS surface after the coordinated rename,
unified session lifecycle, portal-aware paths, actor control sources,
unified command effects, in-room agents, audience interaction, durable agent
runs, verifiable benchmark publication, and historical verifier kits.
TypeScript and Python expose generic hosted-session clients
over `gaos.ticks` v1.
Product-specific observations, matchmaking, convenience endpoints, and
environment adapters live with the product that defines them.

The canonical packages are `@yugao-gaos/gaos-sdk` and `gaos-sdk`; Python code
imports `gaos_sdk`. Zonoid's Arena adapter now lives in the Zonoid repository
instead of this SDK.

[Read the v1.0 migration guide →](docs/releases.md#migration-to-v100)

## The verifiable arm

A replay is independently checkable only while its historical reducer and
semantic adapter remain available and their identity is trusted outside the
replay.

Products can package that code as a content-addressed verifier kit:

```sh
gaos verifier pack ./adapter.bundle.mjs \
  --game creator/demo@1.0.0 \
  --adapter creator/demo-adapter@1.0.0 \
  --output creator-demo.gaos-verifier

gaos verifier inspect creator-demo.gaos-verifier
```

GAOS owns kit packing, inspection, integrity, resolution, caching, and
restricted execution. Products own export, publication, and retention. An
independently obtained manifest, catalog, or allowlist decides which digest to
trust.

[Understand the verification boundary →](docs/trust-and-verification.md)

## Development

```sh
npm install
npm run typecheck
npm test
npm run build
npm run docs:build
```

See [CONTRIBUTING.md](CONTRIBUTING.md) and [LICENSE](LICENSE).

## Protecting a hosted game

These opt-in host helpers run outside the reducer. They leave protocol messages and replay hashes unchanged.

```ts
import { boundedRequest, rateLimitResponse, checkSocketMessage } from '@yugao-gaos/gaos-sdk/transport-guards';

// At the HTTP boundary, before storage or JSON parsing
const busy = await rateLimitResponse(env.API_LIMIT, trustedClientKey, 60);
if (busy) return busy;
const input = await boundedRequest(request, 65536);
if (!input) return new Response(null, { status: 413 });
// Verify signed bytes on input before parsing. The original body has been consumed.

// At the WebSocket boundary, before decoding any command or resync
const result = checkSocketMessage(data, socket.deserializeAttachment(), Date.now(), {
  maxBytes: 16384, maxMessages: 120, windowMs: 10000,
});
if (result.closeCode) return socket.close(result.closeCode);
socket.serializeAttachment(result.window);
```

Choose budgets per service. Derive keys from trusted edge metadata or authenticated accounts.
Use a separate window per socket. If the attachment carries other data, merge the window into it.
The host still checks origins, tickets, ownership and command legality. Configure edge DDoS protection
independently. Rate limiting cannot enforce exact monetary or inventory balances.

For generation across Cloudflare Workers, apply the SQL exported as `generationLeaseSchema`
once in a D1 migration. Share one database and the same limits across hosts. Use a separate
kind per provider pool and call the helper only on a cache miss.

```ts
import { runWithGenerationLease } from '@yugao-gaos/gaos-sdk/d1-guards';

const text = await runWithGenerationLease(env.DB,
  { kind: 'story', concurrency: 4, leaseSeconds: 90 },
  () => generateText({ signal: AbortSignal.timeout(25000) }),
);
return text ?? recordedNarration;
```

Capacity exhaustion returns null. Provider failures propagate after releasing the lease.
Keep the provider deadline shorter than the lease, including reading the response.
If a Worker stops, the next claim after expiry recovers the slot. Hosts own durable job
scheduling, deduplication, fallback content and spending limits.
