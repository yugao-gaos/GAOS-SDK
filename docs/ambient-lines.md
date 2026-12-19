# Ambient lines

`@yugao-gaos/gaos-sdk/ambient-lines` keeps short remarks for non-player
speakers, such as an idle line a character says when the player comes back.
Lines are generated in batches ahead of time by a
[reasoning provider](/experience-providers), stored, and served so that each
player only meets lines they have not seen before.

The SDK owns the tag draw, repeat checks, provider order, the batch, and the
pick. Prompts, personas, wording, the store, the per-player seen record, and
what a grant means stay with the product.

## Tags

A line is built from a few tags drawn from a pool the product writes:

```ts
import { drawAmbientTags, type AmbientTag } from '@yugao-gaos/gaos-sdk/ambient-lines';

const pool: AmbientTag[] = [
  { id: 'weather', kind: 'topic', text: 'the weather today' },
  { id: 'prices', kind: 'topic', text: 'prices are up', weight: 2 },
  { id: 'hint-12', kind: 'hint', text: 'the north door sticks', grant: 'hint-12' },
];

const tags = drawAmbientTags(pool, {
  count: 2,
  random: seededRandom,
  eligible: (tag) => !alreadyUnlocked(tag.grant),
  prefer: (tag) => (tag.kind === 'hint' ? 1 : 0),
});
```

The draw is weighted and without replacement. Each pick walks the eligible
tags in pool order, so the same pool, options, and `random` sequence always
give the same tags. A tag with `weight: 0` is never drawn unless `prefer` adds
weight. At most `maxGranting` tags (default 1) carry a `grant`.

A `grant` is an opaque id. The SDK copies it onto every line built from that
tag and never reads it. The product decides what serving such a line gives the
player.

## Generating one line

`generateAmbientLine()` runs the drawn tags through the product's prompt on
top of `finalizeNarration()` from [narration](/narration), so provider order,
deadlines, abort, and the attempt report work the same way:

```ts
import { generateAmbientLine } from '@yugao-gaos/gaos-sdk/ambient-lines';

const result = await generateAmbientLine({
  speakerId: 'speaker-7',
  scope: `${worldId}:${dayKey}`,
  tags,
  request: productPrompt(persona, tags),
  reasoning: [hostedModel, localModel],
  parse: (text) => JSON.parse(text).line,
  previous: recentLines,
  accept: (line) => !line.includes('*'),
  fallbackLine: authoredLine,
  providerTimeoutMs: 20_000,
});
```

An answer is accepted when `parse` (default: the trimmed text) returns a line
that is not empty, fits `maxLength` (default 240), does not repeat `previous`,
and passes `accept`. Otherwise the next provider is tried, then
`fallbackLine`, which must also fit and not repeat. Attempts record why an
answer was rejected (`parse failed`, `too long`, `repeated line`) but never
contain the text.

The returned `AmbientLine` has the speaker, scope, text, the drawn `tagIds`,
and `grants` taken from the drawn tags. Grants never come from the model text,
so a model cannot hand out something the draw did not choose. `id` is a stable
hash of the speaker and the text (`ambientLineId()`), so the same words have
the same id in every scope.

## Repeats

`ambientOverlap(a, b)` is the share of distinct words two lines have in
common, ignoring case and punctuation, from 0 to 1. `isRepeatedLine(text,
previous, threshold)` is true when any previous line reaches the threshold
(default 0.6). Pass `repeatThreshold` to the generator or the batch to change
it.

## Batches

```ts
import {
  MemoryAmbientLineStore,
  pregenerateAmbientLines,
} from '@yugao-gaos/gaos-sdk/ambient-lines';

const result = await pregenerateAmbientLines({
  scope: `${worldId}:${dayKey}`,
  speakers: speakers.map((speaker) => ({
    speakerId: speaker.id,
    pool: speaker.pool,
    count: 6,
    tagsPerLine: 2,
    request: (tags) => productPrompt(speaker.persona, tags),
    fallbackLine: speaker.authoredLine,
  })),
  reasoning: [hostedModel],
  store: productStore,
  random: seededRandom,
  concurrency: 2,
});
// { generated, fallbacks, failed, attempts }
```

Tags for every line are drawn first, in plan order, so the draw does not
depend on provider timing or `concurrency`. Speakers run side by side; each
speaker's lines are made one after another and avoid repeating the speaker's
stored lines (in every scope) and each other. A speaker whose draw, prompt,
or store fails is counted in `failed` and the batch carries on. Aborting
`signal` rejects the batch with the signal's reason.

`AmbientLineStore` has `put(line)` and `list(speakerId, scope?)`.
`MemoryAmbientLineStore` is an in-memory store for tests and single processes.

## Serving

```ts
import { pickUnseenAmbientLine } from '@yugao-gaos/gaos-sdk/ambient-lines';

const line = pickUnseenAmbientLine(await productStore.list(speakerId), {
  hasSeen: (lineId) => playerRecord.has(lineId),
  random: Math.random,
  scope: currentScope,
});
if (line) {
  show(line.text);
  playerRecord.add(line.id);
  for (const grant of line.grants) productGrant(player, grant);
} else {
  show(authoredLine);
}
```

With `scope`, unseen lines in that scope come first, then the scope of the
newest other unseen line. It returns `undefined` when the player has seen every
line, and the product falls back to its own line. The seen record lives in the
product; the SDK only asks `hasSeen`.
