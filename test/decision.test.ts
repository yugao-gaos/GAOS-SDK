import { describe, expect, it } from 'vitest';
import { ControlSourceRegistry } from '../src/control.js';
import {
  decide,
  defaultModelPrompt,
  firstCandidate,
  fromDecisionPipeline,
  highestScore,
  modelSelector,
  parseModelPick,
  seededPick,
  selectInOrder,
  weightedEstimates,
  type CandidateGenerator,
  type CandidateSelector,
  type DecisionCandidate,
  type DecisionRequest,
} from '../src/decision.js';
import type {
  ExperienceReasoningProvider,
  ExperienceReasoningRequest,
} from '../src/experience-providers.js';
import type { SubmittedAction } from '../src/engine/contracts.js';

const action = (id: string): SubmittedAction => ({ id, seat: 'north' });

const candidates: DecisionCandidate[] = [
  {
    id: 'thrust',
    action: action('thrust'),
    summary: 'Thrust at the tail',
    score: 3,
    estimates: { stagger: 3, shield: 0 },
    steps: [{ label: 'Lance', detail: 'two hexes, startup 2', estimates: { stagger: 3 } }],
  },
  {
    id: 'guard',
    action: action('guard'),
    summary: 'Guard Alden',
    score: 2,
    estimates: { stagger: 0, shield: 4 },
  },
  {
    id: 'rest',
    action: action('rest'),
    summary: 'Rest',
    score: 0,
  },
];

const generator: CandidateGenerator = { id: 'test', generate: () => candidates };

function request(overrides: Partial<DecisionRequest> = {}): DecisionRequest {
  return {
    subject: { kind: 'seat', seat: 'north' },
    kind: 'plan',
    observation: {},
    tick: 4,
    ...overrides,
  };
}

function model(texts: readonly (string | Error)[], seen: ExperienceReasoningRequest[] = []): ExperienceReasoningProvider {
  let call = 0;
  return {
    descriptor: { id: 'fake-model', kind: 'reasoning', locality: 'local' },
    async *generate(input) {
      seen.push(input);
      const next = texts[Math.min(call++, texts.length - 1)];
      if (next instanceof Error) throw next;
      if (next) yield { type: 'text_delta', delta: next };
      yield { type: 'completed', usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.001 } };
    },
  };
}

describe('rule selectors', () => {
  it('first, highest score, and weighted estimates rank deterministically', async () => {
    const first = await decide(generator, firstCandidate(), request());
    expect(first?.candidate.id).toBe('thrust');

    const ranked = highestScore().rank(request(), [candidates[2]!, candidates[1]!, candidates[0]!]);
    expect(ranked.map((entry) => entry.candidateId)).toEqual(['thrust', 'guard', 'rest']);

    const careful = weightedEstimates({ id: 'careful', weights: { stagger: 0.5, shield: 1 } });
    expect((await decide(generator, careful, request()))?.candidate.id).toBe('guard');
    expect(careful.weights).toEqual({ stagger: 0.5, shield: 1 });
  });

  it('ties keep generator order and unscored candidates rank last', () => {
    const tied: DecisionCandidate[] = [
      { id: 'a', action: action('a'), summary: 'a' },
      { id: 'b', action: action('b'), summary: 'b', score: 1 },
      { id: 'c', action: action('c'), summary: 'c', score: 1 },
    ];
    expect(highestScore().rank(request(), tied).map((entry) => entry.candidateId)).toEqual(['b', 'c', 'a']);
  });

  it('rejects non-finite weights', () => {
    expect(() => weightedEstimates({ id: 'bad', weights: { stagger: Number.NaN } })).toThrow(TypeError);
  });

  it('seeded pick is reproducible and temperature 0 is the best', async () => {
    const pick = seededPick({ id: 'seeded', ranker: highestScore(), seed: (input) => input.tick, temperature: 2 });
    const one = await pick.select(request(), candidates);
    const two = await pick.select(request(), candidates);
    expect(one).toEqual(two);
    const greedy = seededPick({ id: 'greedy', ranker: highestScore(), seed: () => 1, temperature: 0 });
    expect((await greedy.select(request(), candidates))?.candidateId).toBe('thrust');
  });
});

describe('decide', () => {
  it('drops illegal candidates and falls back to the first legal one', async () => {
    const result = await decide(generator, firstCandidate(), request({ legalActions: [action('guard'), action('rest')] }));
    expect(result?.candidate.id).toBe('guard');
    expect(result?.record.candidateIds).toEqual(['guard', 'rest']);
  });

  it('applies the product legality check', async () => {
    const result = await decide(generator, firstCandidate(), request({ isLegal: (entry) => entry.id !== 'thrust' }));
    expect(result?.candidate.id).toBe('guard');
  });

  it('returns null when nothing is legal or the request is aborted', async () => {
    expect(await decide(generator, firstCandidate(), request({ legalActions: [] }))).toBeNull();
    const controller = new AbortController();
    controller.abort();
    expect(await decide(generator, firstCandidate(), request({ signal: controller.signal }))).toBeNull();
  });

  it('falls back to the first candidate on null, invalid, or thrown selections and records why', async () => {
    const nothing: CandidateSelector = { id: 'nothing', kind: 'custom', select: () => null };
    const invented: CandidateSelector = { id: 'invented', kind: 'custom', select: () => ({ candidateId: 'fly', selectorId: 'invented' }) };
    const broken: CandidateSelector = { id: 'broken', kind: 'custom', select: () => { throw new Error('boom'); } };
    for (const [selector, reason] of [[nothing, 'null'], [invented, 'invalid'], [broken, 'error']] as const) {
      const result = await decide(generator, selector, request());
      expect(result?.candidate.id).toBe('thrust');
      expect(result?.fallback?.reason).toBe(reason);
      expect(result?.record).toMatchObject({ ruleCandidateId: 'thrust', chosenCandidateId: 'thrust', fallback: reason, selectorId: 'first' });
    }
  });

  it('rejects duplicate or empty candidate ids', async () => {
    const duplicate: CandidateGenerator = { id: 'dup', generate: () => [candidates[0]!, candidates[0]!] };
    await expect(decide(duplicate, firstCandidate(), request())).rejects.toThrow(/duplicate/);
  });

  it('accepts product actions that are not SubmittedAction', async () => {
    type Command = { type: string; cards?: string[] };
    const commands: CandidateGenerator<unknown, Command> = {
      id: 'commands',
      generate: () => [
        { id: '0', action: { type: 'submit', cards: ['A'] }, summary: 'A' },
        { id: '1', action: { type: 'submit', cards: ['B'] }, summary: 'B' },
      ],
    };
    const result = await decide(commands, firstCandidate<unknown, Command>(), {
      subject: { kind: 'seat', seat: 'P' },
      kind: 'plan',
      observation: {},
      tick: 0,
      legalActions: [{ cards: ['B'], type: 'submit' }],
    });
    expect(result?.action).toEqual({ type: 'submit', cards: ['B'] });
  });
});

describe('selectInOrder', () => {
  it('uses the first usable answer and reports each fallback', async () => {
    const reasons: string[] = [];
    const chain = selectInOrder([
      { id: 'quiet', kind: 'custom', select: () => null },
      { id: 'invalid', kind: 'custom', select: () => ({ candidateId: 'nope', selectorId: 'invalid' }) },
      highestScore('score'),
    ], { onFallback: (id, reason) => reasons.push(`${id}:${reason}`) });
    const selection = await chain.select(request(), candidates);
    expect(selection).toEqual({ candidateId: 'thrust', selectorId: 'score' });
    expect(reasons).toEqual(['quiet:null', 'invalid:invalid']);
  });
});

describe('modelSelector', () => {
  it('may pick against the rule ranking and says a line; the model sees steps, metrics, and scores', async () => {
    const seen: ExperienceReasoningRequest[] = [];
    const ranker = weightedEstimates({ id: 'balanced', weights: { stagger: 1, shield: 0.5 } });
    const selector = modelSelector({
      id: 'model',
      providers: [model(['{"pick": 2, "line": "  I have you,   Alden. "}'], seen)],
      direction: 'You are a hunter.',
      timeoutMs: 1000,
      ranker,
    });
    const result = await decide(generator, selector, request({ ask: 'Choose your plan.', talk: { speaker: 'Marek', table: 'Alden: cover me!' } }));
    expect(result?.candidate.id).toBe('guard');
    expect(result?.selection.line).toBe('I have you, Alden.');
    expect(result?.record.usage).toEqual({ inputTokens: 10, outputTokens: 5, costUsd: 0.001 });
    const prompt = seen[0]!.messages[1]!.content;
    expect(seen[0]!.messages[0]!.content).toBe('You are a hunter.');
    expect(prompt).toContain('1. Thrust at the tail [rule score 3]');
    expect(prompt).toContain('metrics: stagger +3');
    expect(prompt).toContain('- Lance: two hexes, startup 2 (stagger +3)');
    expect(prompt).toContain('Weights: stagger +1, shield +0.5');
    expect(prompt).toContain('Alden: cover me!');
    expect(seen[0]!.response).toEqual({ kind: 'json' });
  });

  it('has no guards by default, and applies topN and maxScoreGap only when set', async () => {
    const ranker = highestScore();
    const loose = modelSelector({ id: 'm', providers: [model(['{"pick":3,"line":""}'])], direction: '', timeoutMs: 1000, ranker });
    expect((await loose.select(request(), candidates))?.candidateId).toBe('rest');

    const gapped = modelSelector({ id: 'm', providers: [model(['{"pick":3,"line":"zzz"}'])], direction: '', timeoutMs: 1000, ranker, maxScoreGap: 1 });
    expect(await gapped.select(request(), candidates)).toMatchObject({ candidateId: 'thrust', guard: 'score-gap' });

    const seen: ExperienceReasoningRequest[] = [];
    const top = modelSelector({ id: 'm', providers: [model(['{"pick":3,"line":""}'], seen)], direction: '', timeoutMs: 1000, ranker, topN: 2 });
    expect(await top.select(request(), candidates)).toBeNull();
    expect(seen[0]!.messages[1]!.content).not.toContain('Rest');
  });

  it('asks once more after an empty answer, then tries the next provider after an error', async () => {
    const again = modelSelector({ id: 'm', providers: [model(['', '{"pick":2}'])], direction: '', timeoutMs: 1000 });
    expect((await again.select(request(), candidates))?.candidateId).toBe('guard');

    const next = modelSelector({
      id: 'm',
      providers: [model([new Error('down')]), model(['{"pick":1,"line":"go"}'])],
      direction: '',
      timeoutMs: 1000,
    });
    expect((await next.select(request(), candidates))?.line).toBe('go');
  });

  it('returns null on timeout, on an illegal pick, and when shouldAsk declines', async () => {
    const stuck: ExperienceReasoningProvider = {
      descriptor: { id: 'stuck', kind: 'reasoning', locality: 'cloud' },
      async *generate() {
        await new Promise(() => {});
        yield { type: 'completed' };
      },
    };
    const slow = modelSelector({ id: 'm', providers: [stuck], direction: '', timeoutMs: 20 });
    expect(await slow.select(request(), candidates)).toBeNull();

    const wild = modelSelector({ id: 'm', providers: [model(['{"pick":9}'])], direction: '', timeoutMs: 1000 });
    expect(await wild.select(request(), candidates)).toBeNull();

    const seen: ExperienceReasoningRequest[] = [];
    const lazy = modelSelector({
      id: 'm',
      providers: [model(['{"pick":1}'], seen)],
      direction: '',
      timeoutMs: 1000,
      shouldAsk: () => false,
    });
    expect(await lazy.select(request(), candidates)).toBeNull();
    expect(seen).toHaveLength(0);
  });

  it('a model chain falls back to rules inside decide', async () => {
    const chain = selectInOrder([
      modelSelector({ id: 'm', providers: [model(['not json'])], direction: '', timeoutMs: 1000 }),
      weightedEstimates({ id: 'careful', weights: { shield: 1 } }),
    ]);
    const result = await decide(generator, chain, request());
    expect(result?.selection.selectorId).toBe('careful');
    expect(result?.candidate.id).toBe('guard');
  });
});

describe('parseModelPick', () => {
  it('reads a 1-based pick and enforces the line policy', () => {
    expect(parseModelPick('ok {"pick": 2, "line": " a  b "}', 3)).toEqual({ index: 1, line: 'a b' });
    expect(parseModelPick('{"pick": 2, "line": ""}', 3, { line: 'required' })).toBeNull();
    expect(parseModelPick('{"pick": 2}', 3, { line: 'required' })).toBeNull();
    expect(parseModelPick('{"pick": 2, "line": "x"}', 3, { line: 'none' })).toEqual({ index: 1, line: '' });
    expect(parseModelPick(`{"pick": 1, "line": "${'x'.repeat(161)}"}`, 3)).toBeNull();
    expect(parseModelPick('{"pick": 0}', 3)).toBeNull();
    expect(parseModelPick('{"pick": "1"}', 3)).toBeNull();
    expect(parseModelPick('nothing', 3)).toBeNull();
  });
});

describe('defaultModelPrompt', () => {
  it('lists candidates with numbers and the answer format', () => {
    const messages = defaultModelPrompt({
      request: request(),
      shown: [{ number: 1, candidate: candidates[0]! }],
      direction: 'rules',
    });
    expect(messages[1]!.content).toContain('1. Thrust at the tail');
    expect(messages[1]!.content).toContain('"pick"');
  });
});

describe('fromDecisionPipeline', () => {
  it('binds a generator and selector to a seat through the control registry', async () => {
    const records: string[] = [];
    const source = fromDecisionPipeline('north-ai', generator, highestScore(), {
      kind: 'plan',
      onDecision: (result) => records.push(result.record.chosenCandidateId),
    });
    expect(source.kind).toBe('decision-pipeline');
    const registry = new ControlSourceRegistry([source]);
    registry.bind({ kind: 'seat', seat: 'north' }, 'north-ai');
    const decision = await registry.decide({
      subject: { kind: 'seat', seat: 'north' },
      observation: {},
      legalActions: candidates.map((entry) => entry.action),
      tick: 1,
    });
    expect(decision?.action).toEqual(action('thrust'));
    expect(records).toEqual(['thrust']);
  });
});
