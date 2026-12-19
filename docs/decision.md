# Candidate decisions

`@yugao-gaos/gaos-sdk/decision` splits an AI decision into three parts that a
product wires together:

1. **Generator (product-owned).** Rule code proposes a short list of concrete
   candidates. By convention the first one is the rules' own preference.
2. **Selector.** Picks one candidate. The SDK ships rule selectors and a model
   selector; a product can implement `CandidateSelector` itself.
3. **Composition.** `selectInOrder` chains selectors, and `decide` guarantees a
   result: any selector failure falls back to the first legal candidate.

A selector can only name a candidate the generator produced. A model never
writes an action.

```ts
import {
  decide,
  modelSelector,
  selectInOrder,
  weightedEstimates,
} from '@yugao-gaos/gaos-sdk/decision';
import { createOpenAICompatibleReasoningProvider } from '@yugao-gaos/gaos-sdk/reasoning-providers';

const balanced = weightedEstimates({ id: 'balanced', weights: { damage: 1, shield: 0.5 } });
const selector = selectInOrder([
  modelSelector({
    id: 'chat-pick',
    providers: [createOpenAICompatibleReasoningProvider({
      id: 'openrouter',
      endpoint: 'https://openrouter.ai/api/v1/chat/completions',
      model: 'your-model-id',
      apiKey: serverSideKey,
    })],
    direction: productSystemPrompt,
    timeoutMs: 5_000,
    ranker: balanced,
  }),
  balanced,
]);

const result = await decide(planGenerator, selector, {
  subject: { kind: 'seat', seat: 'north' },
  kind: 'plan',
  observation: seatView,
  legalActions,
  tick,
});
```

## Candidates

Each `DecisionCandidate` carries the concrete `action`, a `summary`, and
optionally a total `score`, per-metric `estimates`, and `steps` that say what
each part of the plan does. The model selector shows all of this, so a model
can judge whether the rule score matches its own intent. The `summary` and
`steps` are the information boundary: put nothing in them that the subject may
not know.

When `legalActions` is given, candidates whose action does not match one are
dropped before any selector sees them. `isLegal` adds a product check.
Actions with a string `id` are compared like other agent actions; other
product command objects are compared as key-order-independent JSON. Pass
`actionKey` to `decide` to override this.

## Selectors

| Selector | Kind | Picks |
|---|---|---|
| `firstCandidate()` | rule | the generator's own first |
| `highestScore()` | rule | highest `score`, earlier candidate on ties |
| `weightedEstimates({ weights })` | rule | highest weighted sum of `estimates` |
| `seededPick({ ranker, seed, temperature })` | rule | deterministic softmax sample over a ranker |
| `modelSelector({ providers, ... })` | model | whatever the model chooses among the shown candidates |

Rule selectors are deterministic. Seed `seededPick` from match state, never
from `Math.random`.

The model selector tries providers in the given order, asks once more after an
empty answer, and returns `null` on timeout, error, or an unusable answer so the
next selector in the chain runs. Two guards are available and off by default:
`topN` shows only the ranker's best N, and `maxScoreGap` replaces a pick that
scores more than the gap below the best with the best.

## Teammate support

Some plans only work if a teammate makes something true first. A slow actor
that acts after its target moves can ask teammates to hold the target in
place, or plan for where the target will be. `./decision` covers the rule side
of that exchange; the product decides when to ask and how the question appears
at the table.

1. The asking seat's generator tags each candidate that only works with help
   `assumesSupportTag(need)` (`assumes:<need>`), and also offers candidates that
   work without it.
2. Each teammate answers with `answerSupportRequest(request, teammate,
   candidates)`. It promises when its preferred candidate is tagged
   `providesSupportTag(need)` (`provides:<need>`), or, with `maxScoreLoss`, when
   a providing candidate scores within that loss; `candidateId` names the
   candidate it should then play. Human teammates answer through the product's
   own chat or buttons and produce the same `SupportReply`.
3. `collectSupport(request, teammates, replies)` combines the replies:
   `promised` as soon as one teammate promises, `refused` once every asked
   teammate refused, otherwise `unknown`. A teammate's latest reply counts.
4. `supportSelector({ need, support })` picks among the asking seat's
   candidates: the best candidate that assumes support when it was promised,
   otherwise the best one that does not. Unknown counts as no support. If every
   candidate assumes support, the best of them is still chosen.

```ts
const outcome = collectSupport(request, teammates, replies);
const selector = selectInOrder([
  modelSelector({ providers }), // optional: sees describeSupport(outcome) in talk.table
  supportSelector({ need: 'hold-target', support: () => outcome }),
]);
```

`describeSupport(outcome)` returns one plain sentence for chat or a model
prompt. Give the asking seat a deadline in product time: when it passes, decide
with whatever `collectSupport` reports.

## Scenario scoring

When the subject cannot know which of a few futures will happen, for example
whether a target stays put or relocates before a slow plan lands, it can score
each plan in every future and play the best weighted total.

```ts
const scored = scoreAcrossScenarios({
  scenarios: [
    { id: 'stays', weight: 0.5, context: boardNow },
    { id: 'relocates', weight: 0.5, context: boardAfterMove },
  ],
  shortlist: (scenario) => bestPlansOn(scenario.context), // best first
  shortlistSize: 4,
  key: (plan) => plan.order,
  score: (plan, scenario) => scorePlanOn(scenario.context, plan), // number, { score, complete }, or undefined
});
const candidates = scenarioCandidates(scored, (entry) => ({ action: toAction(entry.plan), summary: describe(entry.plan) }));
```

Each scenario's shortlist is cut to `shortlistSize`, the union is scored in
every scenario, and plans are returned best first by the weighted mean
(weights are normalized by their sum; ties keep first-proposed order). A plan
that cannot be scored in some scenario is dropped, or counted as zero there
with `missing: 'zero'`. `complete: false` is passed through for the product to
decide where the plan should be played.

`scenarioCandidates` makes the total the candidate `score` and adds each
scenario's score as an estimate under `scenarioMetric(id)` (`scenario:<id>`),
so `highestScore`, `weightedEstimates`, guards, and the model selector work
unchanged. Combine it with [teammate support](#teammate-support) when a
teammate's promise should settle which scenario counts.

## Records, replay, and control

`decide` returns a `record` with the candidate ids, the rules' first choice,
the chosen candidate, the selector, any fallback or guard, and model usage. It
is for logs and tuning, not for state: only the accepted command enters replay,
so a model's nondeterminism never affects verification.

`fromDecisionPipeline(id, generator, selector)` returns a `ControlSource` of kind
`decision-pipeline`, so a seat or actor can be bound to it through
`ControlSourceRegistry` and switched at runtime like any other source.

## Reasoning providers

`@yugao-gaos/gaos-sdk/reasoning-providers` implements the
`ExperienceReasoningProvider` contract for OpenAI-compatible chat completions
(OpenAI, OpenRouter, most gateways) and local Ollama. Both are non-streaming and
report usage on the `completed` event. Keep API keys on a server you control.
