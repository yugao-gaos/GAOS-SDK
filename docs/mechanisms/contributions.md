# Contributions and Shapley values

Two small helpers for measuring what one seat or agent adds to a team: a ledger
that records who helped whom during play, and exact Shapley values that turn
"how well did each group of seats do" into each seat's share of the result.

## Contribution ledger

`ContributionLedger` keeps credited amounts in the order they happen. The
product chooses the seat ids, beneficiaries, stage names and metric names.

```ts
const ledger = new ContributionLedger<Seat, Seat | 'party', 'supplied' | 'used'>();

// An effect that pays off at once.
ledger.credit({ provider: 'healer', effect: 'Mend' }, 'tank', 'used', 'health', 3);

// An effect that pays off later: track it, credit it when it lands, then clear it.
ledger.track('ward:tank', { provider: 'mage', effect: 'Ward' });
ledger.effect('ward:tank', 'tank', 'used', 'damage-prevented', 2);
ledger.clear('ward:tank');
```

- Amounts of zero or less are ignored.
- `effect` does nothing when nothing is tracked under the key.
- `tracked(key)` returns the origin a later effect would be credited to.
- Products extend the class with their own bookkeeping (for example shields
  that are spent before a seat's own points) and keep calling `credit`.

## Shapley values

`shapleyValues(players, value)` calls `value` once for every subset of
`players`, in the players' order, and returns each player's weighted average
marginal worth, in the order the players were given. The values sum to
`value(all) - value(none)`.

```ts
// Win rate of each group of active seats over the same seeds.
const impact = shapleyValues(['north', 'east', 'south', 'west'], group => winRate(group) * 100);
```

A typical source is a set of replays with the same seeds, one run per group of
seats that are played and the rest left out or handed to a baseline policy.

- Enumeration is exact, so the number of players is limited to
  `SHAPLEY_MAX_PLAYERS` (16).
- Players must be distinct and `value` must return finite numbers.

## Product responsibilities

The product decides what counts as a contribution, which stage an amount
belongs to, which outcomes count as a win, and how each group of seats is
played. The SDK does not interpret metric names.

To measure how long each seat takes over its decisions, see
[decision timing](decision-timing.md).
