import { describe, expect, it } from 'vitest';
import type { ControlSubject } from '../src/control.js';
import {
  answerSupportRequest,
  assumesSupportTag,
  collectSupport,
  decide,
  describeSupport,
  providesSupportTag,
  supportSelector,
  weightedEstimates,
  type CandidateGenerator,
  type DecisionCandidate,
  type DecisionRequest,
  type SupportOutcome,
  type SupportRequest,
} from '../src/decision.js';
import type { SubmittedAction } from '../src/engine/contracts.js';

const seat = (name: string): ControlSubject => ({ kind: 'seat', seat: name });
const act = (id: string, who: string): SubmittedAction => ({ id, seat: who });
const need = 'hold-target';

// A slow striker acts after the target moves. Teammates may hold the target first.
const strikerPlans: DecisionCandidate[] = [
  {
    id: 'strike-here',
    action: act('strike-here', 'striker'),
    summary: 'Strike the target where it stands now',
    score: 9,
    tags: [assumesSupportTag(need)],
  },
  {
    id: 'strike-ahead',
    action: act('strike-ahead', 'striker'),
    summary: 'Strike where the target will be after its announced move',
    score: 5,
    tags: ['predicts:move'],
  },
  {
    id: 'brace',
    action: act('brace', 'striker'),
    summary: 'Brace and wait',
    score: 1,
  },
];

const request: SupportRequest = { id: 'striker:3:hold-target', from: seat('striker'), need, target: 'target-1' };

const anchorPlans = (holds: boolean): DecisionCandidate[] => [
  {
    id: 'push',
    action: act('push', 'anchor'),
    summary: 'Push the target back',
    score: 6,
    ...(holds ? { tags: [providesSupportTag(need)] } : {}),
  },
  {
    id: 'pin',
    action: act('pin', 'anchor'),
    summary: 'Pin the target in place',
    score: 4,
    tags: [providesSupportTag(need)],
  },
];

type Obs = { support?: SupportOutcome };
const decision = (support?: SupportOutcome): DecisionRequest<Obs> => ({
  subject: seat('striker'),
  kind: 'plan',
  observation: support === undefined ? {} : { support },
  tick: 3,
});
const generator: CandidateGenerator<Obs> = { id: 'striker-plans', generate: () => strikerPlans };
const selector = supportSelector<Obs>({ need, support: (r) => r.observation.support });

describe('teammate support', () => {
  it('lets a teammate promise when its preferred plan already provides the need', () => {
    const reply = answerSupportRequest(request, seat('anchor'), anchorPlans(true));
    expect(reply).toEqual({ requestId: request.id, by: seat('anchor'), answer: 'promised', candidateId: 'push' });
  });

  it('refuses when helping would cost more score than allowed, and switches plans when it would not', () => {
    expect(answerSupportRequest(request, seat('anchor'), anchorPlans(false)).answer).toBe('refused');
    const willing = answerSupportRequest(request, seat('anchor'), anchorPlans(false), {
      maxScoreLoss: 2,
      line: (answer, candidate) => (answer === 'promised' ? `I will ${candidate!.summary.toLowerCase()}.` : undefined),
    });
    expect(willing).toMatchObject({ answer: 'promised', candidateId: 'pin', line: 'I will pin the target in place.' });
    expect(answerSupportRequest(request, seat('anchor'), anchorPlans(false), { maxScoreLoss: 1 }).answer).toBe('refused');
  });

  it('answers from a named preferred plan and a product check', () => {
    const reply = answerSupportRequest(request, seat('anchor'), anchorPlans(false), {
      preferredId: 'pin',
      provides: (candidate, asked) => candidate.id === 'pin' && asked.target === 'target-1',
    });
    expect(reply).toMatchObject({ answer: 'promised', candidateId: 'pin' });
    expect(() => answerSupportRequest(request, seat('anchor'), [], { maxScoreLoss: -1 })).toThrow(RangeError);
    expect(answerSupportRequest(request, seat('anchor'), []).answer).toBe('refused');
  });

  it('collects replies into promised, refused, or unknown', () => {
    const teammates = [seat('anchor'), seat('scout')];
    const refusal = { requestId: request.id, by: seat('scout'), answer: 'refused' as const };
    const promise = { requestId: request.id, by: seat('anchor'), answer: 'promised' as const };

    const waiting = collectSupport(request, teammates, [refusal]);
    expect(waiting.status).toBe('unknown');
    expect(waiting.waitingFor).toEqual([seat('anchor')]);

    const promised = collectSupport(request, teammates, [refusal, promise]);
    expect(promised.status).toBe('promised');
    expect(promised.promisedBy).toEqual([seat('anchor')]);

    const changedMind = collectSupport(request, teammates, [refusal, promise, { ...promise, answer: 'refused' }]);
    expect(changedMind.status).toBe('refused');

    const ignored = collectSupport(request, teammates, [
      { ...promise, by: seat('stranger') },
      { ...promise, requestId: 'other' },
    ]);
    expect(ignored.status).toBe('unknown');
    expect(collectSupport(request, [], []).status).toBe('unknown');
  });

  it('keeps the plan that needs support only when it was promised', async () => {
    const promised = collectSupport(request, [seat('anchor')], [answerSupportRequest(request, seat('anchor'), anchorPlans(true))]);
    expect((await decide(generator, selector, decision(promised)))!.candidate.id).toBe('strike-here');

    const refused = collectSupport(request, [seat('anchor')], [answerSupportRequest(request, seat('anchor'), anchorPlans(false))]);
    expect((await decide(generator, selector, decision(refused)))!.candidate.id).toBe('strike-ahead');

    // No answer yet counts as no support.
    expect((await decide(generator, selector, decision()))!.candidate.id).toBe('strike-ahead');
    expect(selector.rank(decision(), strikerPlans).map((entry) => entry.candidateId)).toEqual(['strike-ahead', 'brace', 'strike-here']);
  });

  it('still acts when every plan needs support, and accepts a bare status and a custom ranker', async () => {
    const onlyAssumes = strikerPlans.filter((candidate) => candidate.tags?.includes(assumesSupportTag(need)));
    expect(selector.select(decision(), onlyAssumes)).toMatchObject({ candidateId: 'strike-here', selectorId: 'support:hold-target' });

    const byEstimate = supportSelector({
      need,
      support: () => 'promised',
      ranker: weightedEstimates({ id: 'w', weights: { reach: 1 } }),
      assumes: (candidate) => candidate.id !== 'brace',
    });
    expect(byEstimate.weights).toEqual({ reach: 1 });
    const ranked = byEstimate.rank(decision(), strikerPlans.map((c, i) => ({ ...c, estimates: { reach: i } })));
    expect(ranked.map((entry) => entry.candidateId)).toEqual(['strike-ahead', 'strike-here', 'brace']);
  });

  it('describes the outcome in one sentence', () => {
    const teammates = [seat('anchor'), { kind: 'actor', actorId: 'hound' } as ControlSubject];
    expect(describeSupport(collectSupport(request, teammates, [{ requestId: request.id, by: seat('anchor'), answer: 'promised' }])))
      .toBe('anchor promised: hold-target.');
    expect(describeSupport(collectSupport(request, teammates, []))).toBe('No promise of hold-target yet; waiting for anchor, hound.');
    expect(describeSupport(collectSupport(request, [seat('anchor')], [{ requestId: request.id, by: seat('anchor'), answer: 'refused' }])))
      .toBe('No teammate can provide hold-target.');
    expect(describeSupport(collectSupport(request, [], []))).toBe('No promise of hold-target.');
  });
});
