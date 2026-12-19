import { describe, expect, it } from 'vitest';
import {
  askChatReplies,
  decide,
  defaultChatRepliesPrompt,
  defaultModelPrompt,
  DEFAULT_REPLAN_RULE,
  firstCandidate,
  formatTranscript,
  lastLineBy,
  modelSelector,
  parseChatReplies,
  repeatsLine,
  selectInOrder,
  teammateChatSelector,
  type CandidateGenerator,
  type ChatLine,
  type DecisionCandidate,
  type DecisionRequest,
} from '../src/decision.js';
import type {
  ExperienceReasoningProvider,
  ExperienceReasoningRequest,
} from '../src/experience-providers.js';
import type { SubmittedAction } from '../src/engine/contracts.js';

const action = (id: string): SubmittedAction => ({ id, seat: 'east' });

// Cal's own candidates, best first by the rules.
const plans: DecisionCandidate[] = [
  { id: 'push', action: action('push'), summary: 'Push the left gate', score: 5, estimates: { damage: 5 } },
  { id: 'cover', action: action('cover'), summary: 'Shield Bea', score: 4, estimates: { shield: 4 } },
  { id: 'wait', action: action('wait'), summary: 'Hold position', score: 1 },
];
const generator: CandidateGenerator = { id: 'cal-plans', generate: () => plans };

const transcript: ChatLine[] = [
  { speaker: 'Bea', line: 'Morning, all.', round: 1 },
  { speaker: 'Cal', line: 'I take the left gate.', round: 2 },
  { speaker: 'Bea', line: '  ', round: 2 },
  { speaker: 'Bea', line: 'Cal, can   you cover me instead?', round: 2 },
];

function request(talk: DecisionRequest['talk']): DecisionRequest {
  return { subject: { kind: 'seat', seat: 'east' }, kind: 'plan', observation: {}, tick: 2, talk };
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

const stuck: ExperienceReasoningProvider = {
  descriptor: { id: 'stuck', kind: 'reasoning', locality: 'cloud' },
  async *generate() {
    await new Promise(() => {});
    yield { type: 'completed' };
  },
};

describe('transcript helpers', () => {
  it('formats lines in order with round headings, skipping empty lines and keeping the latest', () => {
    expect(formatTranscript(transcript)).toBe([
      '— Round 1 —',
      'Bea: Morning, all.',
      '— Round 2 —',
      'Cal: I take the left gate.',
      'Bea: Cal, can you cover me instead?',
    ].join('\n'));
    expect(formatTranscript(transcript, { limit: 2, heading: (round) => `[${round}]` }))
      .toBe('[2]\nCal: I take the left gate.\nBea: Cal, can you cover me instead?');
    expect(formatTranscript([{ speaker: 'Bea', line: 'hi', round: 'setup' }, { speaker: 'Cal', line: 'yo' }]))
      .toBe('— setup —\nBea: hi\nCal: yo');
    expect(formatTranscript([])).toBe('');
    expect(() => formatTranscript(transcript, { limit: 0 })).toThrow(RangeError);
  });

  it('finds the latest line by a speaker, optionally within one round', () => {
    expect(lastLineBy(transcript, 'Bea')).toBe('Cal, can you cover me instead?');
    expect(lastLineBy(transcript, 'Bea', 1)).toBe('Morning, all.');
    expect(lastLineBy(transcript, 'Cal', 3)).toBeUndefined();
    expect(lastLineBy(transcript, 'Dee')).toBeUndefined();
  });

  it('detects a line that mostly repeats an earlier one', () => {
    expect(repeatsLine('I take the LEFT gate!', 'I take the left gate.')).toBe(true);
    expect(repeatsLine('Fine, I will cover you, Bea.', 'I take the left gate.')).toBe(false);
    expect(repeatsLine('anything', undefined)).toBe(false);
    expect(repeatsLine('', 'I take the left gate.')).toBe(false);
    expect(repeatsLine('take the gate now please', 'take the gate', 0.5)).toBe(true);
    expect(repeatsLine('take the gate now please', 'take the gate', 0.8)).toBe(false);
    expect(repeatsLine('Café déjà vu', 'café déjà vu')).toBe(true);
    expect(() => repeatsLine('a', 'a', 0)).toThrow(RangeError);
    expect(() => repeatsLine('a', 'a', 1.5)).toThrow(RangeError);
  });
});

describe('defaultModelPrompt with chat context', () => {
  it('shows locked-in teammates and the transcript only when given', () => {
    const plain = defaultModelPrompt({ request: request({ speaker: 'Cal' }), shown: [], direction: '' })[1]!.content;
    expect(plain).not.toContain('locked');
    expect(plain).not.toContain('Round');

    const none = defaultModelPrompt({ request: request({ speaker: 'Cal', lockedIn: [] }), shown: [], direction: '' })[1]!.content;
    expect(none).toContain('Nobody has locked a plan in yet.');

    const full = defaultModelPrompt({
      request: request({ speaker: 'Cal', persona: 'Cal, calm and brief.', lockedIn: ['Bea'], transcript }),
      shown: [{ number: 1, candidate: plans[0]! }],
      direction: '',
    })[1]!.content;
    expect(full).toContain('You are Cal, calm and brief.');
    expect(full).toContain('Already locked in: Bea.');
    expect(full).toContain('— Round 2 —\nCal: I take the left gate.');
  });
});

describe('teammateChatSelector', () => {
  it('requires a line the first time the teammate speaks', async () => {
    const seen: ExperienceReasoningRequest[] = [];
    const selector = teammateChatSelector({ id: 'chat', providers: [model(['{"pick": 2, "line": ""}'], seen)], direction: 'Voice.', timeoutMs: 1000 });
    const result = await decide(generator, selector, request({ speaker: 'Cal', transcript }));
    expect(result?.candidate.id).toBe('push');
    expect(result?.fallback?.reason).toBe('null');
    expect(result?.selection.line).toBeUndefined();
    expect(seen[0]!.messages[0]!.content).toBe('Voice.');

    const optional = teammateChatSelector({ id: 'chat', providers: [model(['{"pick": 2, "line": ""}'])], direction: '', timeoutMs: 1000, firstLine: 'optional' });
    expect((await optional.select(request({ speaker: 'Cal' }), plans))?.candidateId).toBe('cover');
  });

  it('when choosing again it adds the re-plan rule and may switch plans and answer', async () => {
    const seen: ExperienceReasoningRequest[] = [];
    const selector = teammateChatSelector({
      id: 'chat',
      providers: [model(['{"pick": 2, "line": "Fine, Bea, I have you covered."}'], seen)],
      direction: (input) => `Voice for ${input.talk?.speaker}.`,
      timeoutMs: 1000,
    });
    const spoke = lastLineBy(transcript, 'Cal', 2);
    const result = await decide(generator, selector, request({ speaker: 'Cal', spoke, transcript, lockedIn: ['Bea'] }));
    expect(result?.candidate.id).toBe('cover');
    expect(result?.selection.line).toBe('Fine, Bea, I have you covered.');
    expect(seen[0]!.messages[0]!.content).toBe(`Voice for Cal.\n\n${DEFAULT_REPLAN_RULE}`);
    expect(seen[0]!.messages[1]!.content).toContain('Your earlier line: "I take the left gate."');

    const custom: ExperienceReasoningRequest[] = [];
    const noRule = teammateChatSelector({ id: 'c', providers: [model(['{"pick":1}'], custom)], direction: 'Voice.', timeoutMs: 1000, replanRule: '' });
    await noRule.select(request({ speaker: 'Cal', spoke }), plans);
    expect(custom[0]!.messages[0]!.content).toBe('Voice.');
  });

  it('when choosing again an empty line is allowed and a repeated line is dropped while the pick stays', async () => {
    const spoke = 'I take the left gate.';
    const silent = teammateChatSelector({ id: 'chat', providers: [model(['{"pick": 1, "line": ""}'])], direction: '', timeoutMs: 1000 });
    expect(await silent.select(request({ speaker: 'Cal', spoke }), plans)).toMatchObject({ candidateId: 'push' });

    const parrot = teammateChatSelector({ id: 'chat', providers: [model(['{"pick": 3, "line": "I take the left gate!"}'])], direction: '', timeoutMs: 1000 });
    const repeated = await parrot.select(request({ speaker: 'Cal', spoke }), plans);
    expect(repeated).toMatchObject({ candidateId: 'wait', selectorId: 'chat' });
    expect(repeated).not.toHaveProperty('line');

    const strict = teammateChatSelector({ id: 'chat', providers: [model(['{"pick": 1, "line": "I take the left gate, then rest."}'])], direction: '', timeoutMs: 1000, repeatThreshold: 1 });
    expect((await strict.select(request({ speaker: 'Cal', spoke }), plans))?.line).toBe('I take the left gate, then rest.');
    expect(() => teammateChatSelector({ id: 'chat', providers: [model([''])], direction: '', timeoutMs: 1000, repeatThreshold: 2 })).toThrow(RangeError);
  });

  it('enforces the max line length and falls back to the rule pick with no line', async () => {
    const chain = selectInOrder([
      teammateChatSelector({ id: 'chat', providers: [model(['{"pick": 2, "line": "much too long a line"}'])], direction: '', timeoutMs: 1000, maxLineLength: 10 }),
      firstCandidate(),
    ]);
    const result = await decide(generator, chain, request({ speaker: 'Cal' }));
    expect(result?.selection).toEqual({ candidateId: 'push', selectorId: 'first' });

    const garbled = teammateChatSelector({ id: 'chat', providers: [model(['sure, plan two!'])], direction: '', timeoutMs: 1000 });
    expect(await garbled.select(request({ speaker: 'Cal', spoke: 'x' }), plans)).toBeNull();
    const slow = teammateChatSelector({ id: 'chat', providers: [stuck], direction: '', timeoutMs: 20 });
    expect(await slow.select(request({ speaker: 'Cal' }), plans)).toBeNull();
  });

  it('leaves modelSelector behavior unchanged', async () => {
    const plain = modelSelector({ id: 'm', providers: [model(['{"pick": 1, "line": "I take the left gate."}'])], direction: '', timeoutMs: 1000 });
    expect((await plain.select(request({ speaker: 'Cal', spoke: 'I take the left gate.' }), plans))?.line).toBe('I take the left gate.');
  });
});

describe('parseChatReplies', () => {
  it('keeps valid replies from listed responders, each once, up to the limit', () => {
    const text = 'Here: {"replies": [{"who": "bea", "line": "  Good   call. "}, {"who": "bea", "line": "again"},'
      + ' {"who": "zed", "line": "hi"}, {"who": "dee", "line": ""}, {"who": "dee", "line": 4}, null,'
      + ' {"who": "dee", "line": "On it."}, {"who": "host", "line": "Third"}]}';
    expect(parseChatReplies(text, ['bea', 'dee', 'host'])).toEqual([
      { who: 'bea', line: 'Good call.' },
      { who: 'dee', line: 'On it.' },
    ]);
    expect(parseChatReplies(text, ['bea', 'dee', 'host'], { maxReplies: 3 })).toHaveLength(3);
    expect(parseChatReplies('{"replies": [{"who": "bea", "line": "abcdef"}]}', ['bea'], { maxLineLength: 5 })).toEqual([]);
    expect(parseChatReplies('{"replies": []}', ['bea'])).toEqual([]);
    expect(parseChatReplies('{"replies": "none"}', ['bea'])).toBeNull();
    expect(parseChatReplies('{"replies": [', ['bea'])).toBeNull();
    expect(parseChatReplies('no json', ['bea'])).toBeNull();
  });
});

describe('askChatReplies', () => {
  const responders = [
    { id: 'bea', name: 'Bea', about: 'Locked in: guard the gate.', spoke: 'I guard the gate.' },
    { id: 'dee', name: 'Dee', about: 'Locked in: rest.' },
  ];

  it('asks with the transcript and the line being answered, and drops repeats', async () => {
    const seen: ExperienceReasoningRequest[] = [];
    const result = await askChatReplies(
      { providers: [model(['{"replies": [{"who": "bea", "line": "I guard the gate."}, {"who": "dee", "line": "Sounds good."}]}'], seen)], direction: 'Voices.', timeoutMs: 1000 },
      { table: 'Turn 2.', transcript, said: { speaker: 'Cal', line: 'Who covers the left?' }, responders },
    );
    expect(result).toEqual({ replies: [{ who: 'dee', line: 'Sounds good.' }], usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.001 } });
    const prompt = seen[0]!.messages[1]!.content;
    expect(seen[0]!.messages[0]!.content).toBe('Voices.');
    expect(prompt).toContain('Turn 2.');
    expect(prompt).toContain('Bea: Cal, can you cover me instead?');
    expect(prompt).toContain('Cal just said: "Who covers the left?"');
    expect(prompt).toContain('- id bea (Bea): Locked in: guard the gate. Said already: "I guard the gate."');
    expect(prompt).toContain('(at most 2;');
    expect(seen[0]!.response).toEqual({ kind: 'json' });
  });

  it('returns no replies with a reason on failure, and asks nobody without responders', async () => {
    const said = { speaker: 'Cal', line: 'Ready?' };
    expect(await askChatReplies({ providers: [model(['nope'])], direction: '', timeoutMs: 1000 }, { said, responders }))
      .toMatchObject({ replies: [], fallback: 'invalid' });
    expect(await askChatReplies({ providers: [stuck], direction: '', timeoutMs: 20 }, { said, responders }))
      .toEqual({ replies: [], fallback: 'error' });
    expect(await askChatReplies({ providers: [model([new Error('down')])], direction: '', timeoutMs: 1000 }, { said, responders }))
      .toEqual({ replies: [], fallback: 'error' });
    expect(await askChatReplies({ providers: [model([''])], direction: '', timeoutMs: 1000 }, { said, responders }))
      .toMatchObject({ replies: [], fallback: 'null' });
    const next = await askChatReplies(
      { providers: [model([new Error('down')]), model(['', '{"replies": [{"who": "dee", "line": "Yes."}]}'])], direction: '', timeoutMs: 1000 },
      { said, responders },
    );
    expect(next.replies).toEqual([{ who: 'dee', line: 'Yes.' }]);

    const seen: ExperienceReasoningRequest[] = [];
    expect(await askChatReplies({ providers: [model(['{}'], seen)], direction: '', timeoutMs: 1000 }, { responders: [] }))
      .toEqual({ replies: [] });
    expect(seen).toHaveLength(0);
  });

  it('validates options and responders', async () => {
    const base = { providers: [model([''])], direction: '', timeoutMs: 1000 };
    await expect(askChatReplies({ ...base, providers: [] }, { responders })).rejects.toThrow(TypeError);
    await expect(askChatReplies({ ...base, timeoutMs: 0 }, { responders })).rejects.toThrow(RangeError);
    await expect(askChatReplies({ ...base, maxReplies: 0 }, { responders })).rejects.toThrow(RangeError);
    await expect(askChatReplies(base, { responders: [responders[1]!, responders[1]!] })).rejects.toThrow(TypeError);
  });

  it('the default prompt invites one remark when nothing was said', () => {
    const messages = defaultChatRepliesPrompt({ request: { responders: [{ id: 'host', name: 'Host' }] }, direction: 'd', maxReplies: 1 });
    expect(messages[1]!.content).toContain('Nobody has asked anything; one responder may make one remark.');
    expect(messages[1]!.content).toContain('- id host (Host)\n');
  });
});
