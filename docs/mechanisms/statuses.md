# Statuses and conditions

`@yugao-gaos/gaos-sdk/statuses` is one model for three things games usually
build separately:

- **Timed effects and stacking keywords**: a buff that lasts two rounds, a
  counter spent one use at a time, a shield that adds up to a cap.
- **Persistent facts**: a badge on a player profile, a stance chosen at the end
  of a story branch, a flag set by a finished quest.
- **Conditional content**: a line of dialogue, a card option or a quest variant
  that only applies when some status is held or some fact is true.

The SDK keeps the bookkeeping and answers queries. The product decides what
each status means and where grants are stored. Every operation is a pure
function over plain JSON, so grants can live in match state and replay
deterministically, or in a database.

## Definitions and grants

```ts
import { StatusCatalog } from '@yugao-gaos/gaos-sdk/statuses';

const statuses = new StatusCatalog([
  { id: 'armor-up', clock: 'round', stack: 'max', defaults: { duration: 2, strength: 2 } },
  { id: 'guard', clock: 'use', stack: 'sum', cap: 3 },
  { id: 'burn', clock: 'round', stack: 'refresh' },
  { id: 'heat-proof', impliedBy: ['armor-up'] },
  { id: 'trusted', stack: 'unique', printable: true, scope: 'player' },
  { id: 'stance-calm', stack: 'unique', exclusiveGroup: 'stance' },
]);
```

A grant is `{ id, source, duration, strength }`. `duration: null` lasts until
removed; a finite duration counts down when the product ticks the status's
clock. Clocks are product names (`'round'`, `'use'`, `'phase'`), so a game can
have as many as it needs.

| Stack | Several grants combine as |
|---|---|
| `max` (default) | Independent grants; the strongest is the value. |
| `sum` | Added together, trimmed to `cap`. |
| `refresh` | A new grant replaces the same source's earlier one; the newest is the value. |
| `unique` | The first grant stays; later ones are rejected. |

`impliedBy` makes another status count as this one with strength 1.
`exclusiveGroup` keeps at most one member of a group: a new grant displaces the
others.

## Operations

| Method | Effect |
|---|---|
| `grant(grants, grant)` | Add a grant under the stacking rules. |
| `spend(grants, id, amount)` | Spend strength from the oldest grants first. |
| `remove(grants, id, source?)` | Remove all grants of a status, or one source's. |
| `tick(grants, clock, id?)` | Count one clock down by one step; a grant at 1 expires. |
| `strength(grants, id)`, `has(grants, id, min?)` | Combined value. |
| `remaining(grants, id)` | Remaining duration of the grants that set the value; `null` when unlimited. |
| `withDerived(grants, derived)` | Merge statuses derived from other state, skipping ones already granted. |

Each change returns `{ grants, events }`. Events (`granted`, `refreshed`,
`capped`, `rejected`, `displaced`, `spent`, `expired`, `removed`) are ordered and
can drive UI, narration or logs without diffing state.

## Trigger rules

Trigger rules say which statuses apply at a moment and situation. Handlers give
each effect name its meaning:

```ts
const rules = [
  { moment: 'defense', situation: 'physical', status: 'armor-up', effect: 'add' },
  { moment: 'defense', situation: 'physical', status: 'guard', effect: 'add', consumes: true },
  { moment: 'hazard', situation: 'heat', status: 'heat-proof', effect: 'prevent' },
];
const handlers = {
  initial: () => ({ add: 0, prevent: false }),
  effects: {
    add: (r, m) => ({ ...r, add: r.add + m.strength }),
    prevent: (r) => ({ ...r, prevent: true }),
  },
};

const { result, uses } = statuses.query(grants, rules, 'defense', 'physical', handlers);
// Only after the hit really happened:
grants = statuses.commit(grants, uses).grants;
```

`query` never changes grants, so planners and previews can call it freely.

## Conditions and variants

```ts
import { evaluateCondition, pickVariant } from '@yugao-gaos/gaos-sdk/statuses';

const context = {
  catalog: statuses,
  holders: (ref) => ref === 'group' ? teamGrantLists : [myGrants],
  fact: (name) => facts[name],
};

pickVariant('Welcome, traveller.', [
  { when: { has: 'trusted', holder: 'group' }, value: 'Back again? I remember your crew.' },
  { when: { all: [{ fact: 'stage', atLeast: 2 }, { not: { has: 'stance-calm' } }] }, value: '…' },
], context);
```

Conditions are `has`, `fact`, `all`, `any` and `not`. `has` passes when any
holder named by the reference has the status (`every: true` requires all of
them). The first matching variant wins; otherwise the base value is used, so
the base must stand on its own. Every evaluation returns a trace for debugging,
narration and review tools.

## Authoring profiles

`validateCondition` and `validateVariants` check authored content against a
profile. A profile for content that is printed and checked by hand might allow
one `has` on the group, with no combinators or facts, and only statuses marked
`printable`:

```ts
const printed = {
  maxLeaves: 1, allowAll: false, allowAny: false, allowNot: false, allowEvery: false,
  holders: ['group'], facts: false, requirePrintable: true,
};
validateVariants(variants, printed, statuses); // [] when allowed
```

## Awards

`resolveStatusAwards(rules, options)` grants statuses once when a condition
first holds, in authored order, using the same one-shot behaviour as
[triggers](./triggers.md). Each rule is marked before its grants apply, so later
rules in the same pass see earlier awards.

## Relation to other engine helpers

- `engine/durations` models single timed statuses with fixed round, counter and
  phase durations. Statuses add multiple grants per id, product-named clocks,
  stacking and strength.
- `engine/keywords` orders layered effect resolution; statuses answer what is
  active and how strong it is, and can feed that resolution.
