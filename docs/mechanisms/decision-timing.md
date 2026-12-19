# Decision timing

`DecisionStopwatch` measures how long each seat takes over each decision it is
asked to make. Use it in playtests and evaluations to find slow phases, compare
people with AI seats, or check that a change to the rules made a choice easier.

The stopwatch is a local observer. It keeps its records outside match state,
commands and replay, so timing never changes what a match does or how it
verifies. Products choose the seat ids and phase names and decide which seats
to time, for example only the seats a person plays.

## Timing decisions

```ts
import { DecisionStopwatch } from '@yugao-gaos/gaos-sdk/engine';

const timing = new DecisionStopwatch<'north' | 'east' | 'south' | 'west', 'plan' | 'target'>();

// Follow whatever the game is waiting for after each change.
timing.sync(view.waitingFor.map((seat) => ({ seat, phase: view.phase, id: view.promptId })));

// Or drive it by hand.
timing.start({ seat: 'north', phase: 'target', id: 'prompt-7' });
timing.stop('north');        // the seat answered
timing.abandon('east');      // the decision ended without an answer

// Exclude time while the table is hidden or the match is paused.
timing.pause();
timing.resume();
```

- Each seat has at most one open decision; several seats can decide at once.
- `start` with the same phase and id as the open decision changes nothing; a
  different one abandons the open decision and starts the new one.
- `sync(pending)` completes the decisions of seats that are no longer waiting,
  abandons and replaces decisions that changed, and starts new ones. A seat
  may appear only once.
- Paused time is counted in `pausedMs`, never in `activeMs`.
- `current(seat)` and `pending()` show open decisions and their time so far.
- `reset()` abandons open decisions and returns the records for the run that
  ended. The next clock reading starts a new baseline.

## Clock

Pass `now` to use another clock. It defaults to `performance.now()` (or
`Date.now()` where `performance` is missing). A reading that steps back is
treated as no time passing, and a non-finite reading throws.

```ts
let time = 0;
const timing = new DecisionStopwatch({ now: () => time });
```

## Summaries

`timing.summary()`, or `summarizeDecisionTimes(records)` for stored records,
returns count, total, mean, median and longest time for completed decisions:
overall, by seat, by phase and by seat and phase. Groups are sorted by seat,
then phase, in code-unit order, so the same records always give the same
summary. Abandoned decisions are counted separately and left out of every
statistic. `decisionTimingStats(durations)` computes the same figures for any
list of durations.

```ts
const { bySeat, byPhase, bySeatAndPhase, abandoned } = timing.summary();
```

## Product responsibilities

The product decides what a decision is, which seats are timed, when the table
counts as paused, and where reports are kept. Keep timing data out of the
match transcript: it depends on the people at the table, not on the rules.

See also [contributions and Shapley values](contributions.md), the other
evaluation helper for team play.
