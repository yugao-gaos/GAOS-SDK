import { describe, expect, it } from 'vitest';
import {
  decide,
  highestScore,
  scenarioCandidates,
  scenarioMetric,
  scoreAcrossScenarios,
  weightedEstimates,
  type DecisionScenario,
} from '../src/decision.js';
import type { SubmittedAction } from '../src/engine/contracts.js';

// A plan is an order of moves. A target either stays where it is or relocates
// before the plan is played; each future has its own board.
type Board = { name: 'stays' | 'relocates' };
const scenarios: DecisionScenario<Board>[] = [
  { id: 'stays', weight: 0.5, context: { name: 'stays' } },
  { id: 'relocates', weight: 0.5, context: { name: 'relocates' } },
];
const table: Record<string, Partial<Record<Board['name'], number | { score: number; complete: boolean }>>> = {
  'strike|strike': { stays: 10, relocates: 0 },
  'step|strike': { stays: 6, relocates: 6 },
  'wait': { stays: 1, relocates: 1 },
  'lunge': { stays: 4, relocates: { score: 7, complete: false } },
  'unscorable': { stays: 9 },
};
const shortlists: Record<Board['name'], string[]> = {
  stays: ['strike|strike', 'lunge', 'wait', 'strike|strike'],
  relocates: ['step|strike', 'unscorable', 'wait'],
};

const run = (extra: Partial<Parameters<typeof scoreAcrossScenarios<string, Board>>[0]> = {}) =>
  scoreAcrossScenarios<string, Board>({
    scenarios,
    shortlist: (scenario) => shortlists[scenario.context.name],
    key: (plan) => plan,
    score: (plan, scenario) => table[plan]?.[scenario.context.name],
    ...extra,
  });

describe('scenario scoring', () => {
  it('scores the union of every shortlist in every scenario and ranks by weighted total', () => {
    const scored = run();
    expect(scored.map((entry) => [entry.key, entry.total])).toEqual([
      ['step|strike', 6],
      ['lunge', 5.5],
      ['strike|strike', 5],
      ['wait', 1],
    ]);
    expect(scored[1]!.byScenario).toEqual({ stays: { score: 4 }, relocates: { score: 7, complete: false } });
    expect(scored.find((entry) => entry.key === 'wait')!.proposedBy).toEqual(['stays', 'relocates']);
  });

  it('honours weights, shortlist size, and missing scores', () => {
    const leaning = run({ scenarios: [{ ...scenarios[0]!, weight: 3 }, { ...scenarios[1]!, weight: 1 }] });
    expect(leaning[0]!.key).toBe('strike|strike');
    expect(leaning[0]!.total).toBe(7.5);

    expect(run({ shortlistSize: 1 }).map((entry) => entry.key)).toEqual(['step|strike', 'strike|strike']);

    const zero = run({ missing: 'zero' });
    expect(zero.find((entry) => entry.key === 'unscorable')).toMatchObject({
      total: 4.5,
      byScenario: { relocates: { score: 0, complete: false } },
    });
  });

  it('keeps first-proposed order on ties', () => {
    const tied = scoreAcrossScenarios({
      scenarios: [{ id: 'only', weight: 1, context: null }],
      shortlist: () => ['b', 'a'],
      key: (plan) => plan,
      score: () => 1,
    });
    expect(tied.map((entry) => entry.key)).toEqual(['b', 'a']);
  });

  it('refuses scenarios and scores it cannot weigh', () => {
    const base = { shortlist: () => ['a'], key: (plan: string) => plan, score: () => 1 };
    expect(() => scoreAcrossScenarios({ ...base, scenarios: [] })).toThrow('at least one scenario');
    expect(() => scoreAcrossScenarios({ ...base, scenarios: [{ id: 'x', weight: 1, context: 0 }, { id: 'x', weight: 1, context: 0 }] })).toThrow('repeated');
    expect(() => scoreAcrossScenarios({ ...base, scenarios: [{ id: 'x', weight: -1, context: 0 }] })).toThrow(RangeError);
    expect(() => scoreAcrossScenarios({ ...base, scenarios: [{ id: 'x', weight: 0, context: 0 }] })).toThrow('all be zero');
    expect(() => scoreAcrossScenarios({ ...base, scenarios: [{ id: 'x', weight: 1, context: 0 }], shortlistSize: 0 })).toThrow(RangeError);
    expect(() => scoreAcrossScenarios({ ...base, scenarios: [{ id: 'x', weight: 1, context: 0 }], score: () => Number.NaN })).toThrow('finite');
  });

  it('feeds the usual selectors through shared metric names', async () => {
    const candidates = scenarioCandidates<string>(run(), (entry) => ({
      action: { id: entry.key, seat: 'striker' } as SubmittedAction,
      summary: `Play ${entry.key}`,
      ...(entry.key === 'lunge' ? { estimates: { risk: 2 } } : {}),
      ...(entry.key === 'wait' ? { id: 'hold' } : {}),
    }));
    expect(candidates[1]).toMatchObject({
      id: 'lunge',
      score: 5.5,
      estimates: { risk: 2, [scenarioMetric('stays')]: 4, [scenarioMetric('relocates')]: 7 },
    });
    expect(candidates[3]!.id).toBe('hold');

    const request = { subject: { kind: 'seat' as const, seat: 'striker' }, kind: 'plan', observation: null, tick: 0 };
    const generator = { id: 'scenarios', generate: () => candidates };
    expect((await decide(generator, highestScore(), request))!.candidate.id).toBe('step|strike');
    const optimist = weightedEstimates({ id: 'optimist', weights: { [scenarioMetric('stays')]: 1 } });
    expect((await decide(generator, optimist, request))!.candidate.id).toBe('strike|strike');
  });
});
