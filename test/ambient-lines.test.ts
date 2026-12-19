import { describe, expect, it } from 'vitest';
import type {
  ExperienceReasoningProvider,
  ExperienceReasoningRequest,
} from '../src/experience-providers.js';
import {
  MemoryAmbientLineStore,
  ambientLineId,
  ambientOverlap,
  drawAmbientTags,
  generateAmbientLine,
  isRepeatedLine,
  pickUnseenAmbientLine,
  pregenerateAmbientLines,
  type AmbientLine,
  type AmbientLineStore,
  type AmbientSpeakerPlan,
  type AmbientTag,
} from '../src/ambient-lines.js';
import { mulberry32 } from '../src/engine/random.js';

const request: ExperienceReasoningRequest = {
  messages: [{ role: 'system', content: 'Write one short remark.' }],
  maxOutputTokens: 80,
};

type Behavior = { text: string } | { texts: string[] } | 'throw' | 'hang';

function model(id: string, behavior: Behavior, calls: string[] = []): ExperienceReasoningProvider {
  let index = 0;
  return {
    descriptor: { id, kind: 'reasoning', locality: 'cloud' },
    async *generate(_request, signal) {
      calls.push(id);
      if (behavior === 'throw') throw new Error(`${id} is down`);
      if (behavior === 'hang') {
        await new Promise<void>((resolve) => signal?.addEventListener('abort', () => resolve(), { once: true }));
        signal?.throwIfAborted();
        return;
      }
      const text = 'text' in behavior
        ? behavior.text
        : behavior.texts[Math.min(index, behavior.texts.length - 1)] as string;
      index += 1;
      yield { type: 'text_delta', delta: text };
      yield { type: 'completed' };
    },
  };
}

function sequence(values: number[]): () => number {
  let index = 0;
  return () => values[index++ % values.length] as number;
}

const pool: AmbientTag[] = [
  { id: 'weather', kind: 'topic', text: 'the weather' },
  { id: 'market', kind: 'topic', text: 'the market', weight: 3 },
  { id: 'rumor', kind: 'topic', text: 'a rumor', grant: 'note-17' },
  { id: 'secret', kind: 'topic', text: 'a secret', grant: 'note-18' },
  { id: 'never', kind: 'topic', text: 'never drawn', weight: 0 },
];

describe('drawAmbientTags', () => {
  it('is deterministic for the same random source', () => {
    const first = drawAmbientTags(pool, { count: 3, random: mulberry32(7) }).map((tag) => tag.id);
    const second = drawAmbientTags(pool, { count: 3, random: mulberry32(7) }).map((tag) => tag.id);
    expect(first).toEqual(second);
    expect(first).toHaveLength(3);
  });

  it('walks the eligible tags in pool order by weight', () => {
    const weighted = [{ id: 'a', text: 'a', weight: 3 }, { id: 'b', text: 'b' }];
    expect(drawAmbientTags(weighted, { count: 1, random: () => 0.7 }).map((tag) => tag.id)).toEqual(['a']);
    expect(drawAmbientTags(weighted, { count: 1, random: () => 0.8 }).map((tag) => tag.id)).toEqual(['b']);
    expect(drawAmbientTags(weighted, { count: 2, random: () => 0 }).map((tag) => tag.id)).toEqual(['a', 'b']);
  });

  it('never draws a tag twice or a zero-weight tag', () => {
    for (let seed = 1; seed <= 20; seed += 1) {
      const ids = drawAmbientTags(pool, { count: 10, random: mulberry32(seed), maxGranting: 4 })
        .map((tag) => tag.id);
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids).toHaveLength(4);
      expect(ids).not.toContain('never');
    }
  });

  it('respects eligibility and extra preference weight', () => {
    const ids = drawAmbientTags(pool, {
      count: 5,
      random: mulberry32(3),
      eligible: (tag) => tag.id !== 'market',
      maxGranting: 2,
    }).map((tag) => tag.id);
    expect(ids).not.toContain('market');
    expect(ids).toHaveLength(3);
    const preferred = drawAmbientTags(pool, {
      count: 1,
      random: () => 0,
      eligible: (tag) => tag.id === 'never',
      prefer: () => 1,
    });
    expect(preferred.map((tag) => tag.id)).toEqual(['never']);
  });

  it('draws at most maxGranting tags that carry a grant', () => {
    for (let seed = 1; seed <= 20; seed += 1) {
      const one = drawAmbientTags(pool, { count: 4, random: mulberry32(seed) });
      expect(one.filter((tag) => tag.grant !== undefined).length).toBeLessThanOrEqual(1);
      expect(one).toHaveLength(3);
    }
    const none = drawAmbientTags(pool, { count: 4, random: mulberry32(5), maxGranting: 0 });
    expect(none.map((tag) => tag.id).sort()).toEqual(['market', 'weather']);
  });

  it('validates the pool and options', () => {
    expect(() => drawAmbientTags([{ id: 'a', text: 'a' }, { id: 'a', text: 'b' }], { count: 1, random: () => 0 }))
      .toThrow('repeated');
    expect(() => drawAmbientTags([{ id: 'a', text: 'a', weight: -1 }], { count: 1, random: () => 0 }))
      .toThrow('weight');
    expect(() => drawAmbientTags([{ id: '', text: 'a' }], { count: 1, random: () => 0 })).toThrow('id');
    expect(() => drawAmbientTags(pool, { count: -1, random: () => 0 })).toThrow('count');
    expect(() => drawAmbientTags(pool, { count: 1, random: () => 1 })).toThrow('[0, 1)');
    expect(() => drawAmbientTags(pool, { count: 1, random: () => 0, prefer: () => Number.NaN }))
      .toThrow('prefer');
    expect(drawAmbientTags(pool, { count: 0, random: () => 0 })).toEqual([]);
  });
});

describe('ambientOverlap and isRepeatedLine', () => {
  it('compares words without case or punctuation', () => {
    expect(ambientOverlap('The fire is warm.', 'the FIRE, is warm!')).toBe(1);
    expect(ambientOverlap('a b c d', 'a b c e')).toBeCloseTo(0.6);
    expect(ambientOverlap('north wind', 'fresh bread')).toBe(0);
    expect(ambientOverlap('...', 'anything')).toBe(0);
  });

  it('flags a line that overlaps a previous one at or above the threshold', () => {
    const previous = ['The roads are muddy today.', 'Bread is cheap this week.'];
    expect(isRepeatedLine('the roads are muddy today, friend', previous)).toBe(true);
    expect(isRepeatedLine('A storm is coming from the hills.', previous)).toBe(false);
    expect(isRepeatedLine('a b c e', ['a b c d'], 0.6)).toBe(true);
    expect(isRepeatedLine('a b c e', ['a b c d'], 0.7)).toBe(false);
    expect(isRepeatedLine('anything', [])).toBe(false);
    expect(() => isRepeatedLine('x', [], 0)).toThrow('threshold');
  });
});

describe('generateAmbientLine', () => {
  const tags: AmbientTag[] = [
    { id: 'weather', text: 'the weather' },
    { id: 'rumor', text: 'a rumor', grant: 'note-17' },
    { id: 'echo', text: 'an echo', grant: 'note-17' },
  ];
  const base = {
    speakerId: 'keeper',
    scope: 'world-1:day-3',
    tags,
    request,
    now: () => 1_000,
  };

  it('serves a parsed line and copies grants from the tags, not the text', async () => {
    const result = await generateAmbientLine({
      ...base,
      reasoning: [model('hosted', { text: '{"line":"  Rain again. Good for the roses. grant: note-99 "}' })],
      parse: (text) => (JSON.parse(text) as { line?: string }).line,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.line).toEqual({
      id: ambientLineId('keeper', 'Rain again. Good for the roses. grant: note-99'),
      speakerId: 'keeper',
      scope: 'world-1:day-3',
      text: 'Rain again. Good for the roses. grant: note-99',
      tagIds: ['weather', 'rumor', 'echo'],
      grants: ['note-17'],
      source: 'reasoning',
      providerId: 'hosted',
      createdAt: 1_000,
    });
    expect(result.attempts).toEqual([{ stage: 'reasoning', providerId: 'hosted', outcome: 'served' }]);
  });

  it('skips repeats, long lines, and product rejections', async () => {
    const result = await generateAmbientLine({
      ...base,
      reasoning: [
        model('repeat', { text: 'The roads are muddy today!' }),
        model('long', { text: 'x '.repeat(40) }),
        model('styled', { text: '# Heading' }),
        model('good', { text: 'Lanterns are lit early tonight.' }),
      ],
      previous: ['The roads are muddy today.'],
      maxLength: 40,
      accept: (line) => !line.startsWith('#'),
    });
    expect(result.ok && result.line.text).toBe('Lanterns are lit early tonight.');
    expect(result.attempts).toEqual([
      { stage: 'reasoning', providerId: 'repeat', outcome: 'rejected', detail: 'repeated line' },
      { stage: 'reasoning', providerId: 'long', outcome: 'rejected', detail: 'too long' },
      { stage: 'reasoning', providerId: 'styled', outcome: 'rejected' },
      { stage: 'reasoning', providerId: 'good', outcome: 'served' },
    ]);
  });

  it('falls back to the product line after a parse failure and a timeout', async () => {
    const result = await generateAmbientLine({
      ...base,
      reasoning: [model('slow', 'hang'), model('prose', { text: 'not json' })],
      parse: (text) => (text.startsWith('{') ? text : undefined),
      providerTimeoutMs: 10,
      fallbackLine: '  Mind the step.  ',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.line).toMatchObject({ text: 'Mind the step.', source: 'fallback', grants: ['note-17'] });
    expect(result.line.providerId).toBeUndefined();
    expect(result.attempts).toEqual([
      { stage: 'reasoning', providerId: 'slow', outcome: 'timeout' },
      { stage: 'reasoning', providerId: 'prose', outcome: 'rejected', detail: 'parse failed' },
      { stage: 'fallback', outcome: 'served' },
    ]);
  });

  it('reports failure when the fallback is empty, too long, or a repeat', async () => {
    const failing = [model('down', 'throw')];
    expect(await generateAmbientLine({ ...base, reasoning: failing, fallbackLine: ' ' })).toEqual({
      ok: false,
      attempts: [
        { stage: 'reasoning', providerId: 'down', outcome: 'failed', detail: 'down is down' },
        { stage: 'fallback', outcome: 'empty' },
      ],
    });
    const repeat = await generateAmbientLine({
      ...base, reasoning: [], fallbackLine: 'Mind the step.', previous: ['mind the step'],
    });
    expect(repeat).toEqual({ ok: false, attempts: [{ stage: 'fallback', outcome: 'rejected', detail: 'repeated line' }] });
    const long = await generateAmbientLine({ ...base, reasoning: [], fallbackLine: 'Mind the step.', maxLength: 5 });
    expect(long.ok).toBe(false);
    expect(await generateAmbientLine({ ...base, reasoning: [] })).toEqual({ ok: false, attempts: [] });
  });

  it('gives the same words the same id in every scope', async () => {
    const a = await generateAmbientLine({ ...base, reasoning: [model('m', { text: 'Same words.' })] });
    const b = await generateAmbientLine({
      ...base, scope: 'world-1:day-4', reasoning: [model('m', { text: 'Same words.' })],
    });
    expect(a.ok && b.ok && a.line.id === b.line.id).toBe(true);
    expect(ambientLineId('keeper', 'Same words.')).not.toBe(ambientLineId('other', 'Same words.'));
    expect(ambientLineId('keeper', 'Same words.')).toMatch(/^al-[0-9a-f]{16}$/);
  });

  it('rejects with the abort reason and validates its options', async () => {
    const controller = new AbortController();
    const pending = generateAmbientLine({
      ...base, reasoning: [model('slow', 'hang')], fallbackLine: 'unused', signal: controller.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.abort(new Error('player left'));
    await expect(pending).rejects.toThrow('player left');
    await expect(generateAmbientLine({ ...base, speakerId: '', reasoning: [] })).rejects.toThrow('speakerId');
    await expect(generateAmbientLine({ ...base, reasoning: [], maxLength: 0 })).rejects.toThrow('maxLength');
    await expect(generateAmbientLine({ ...base, reasoning: [], repeatThreshold: 2 })).rejects.toThrow('repeatThreshold');
  });
});

describe('pregenerateAmbientLines', () => {
  const plan = (speakerId: string, extra: Partial<AmbientSpeakerPlan> = {}): AmbientSpeakerPlan => ({
    speakerId,
    pool,
    count: 2,
    tagsPerLine: 2,
    request: (tags: readonly AmbientTag[]) => ({
      ...request,
      messages: [...request.messages, { role: 'user' as const, content: tags.map((tag) => tag.text).join(', ') }],
    }),
    ...extra,
  });

  it('generates, stores, and counts lines for each speaker', async () => {
    const store = new MemoryAmbientLineStore();
    const result = await pregenerateAmbientLines({
      speakers: [plan('keeper'), plan('smith')],
      scope: 'day-1',
      reasoning: [model('m', { texts: ['North wind tonight.', 'Fresh bread at dawn.', 'The well runs low.', 'Crows on the roof.'] })],
      store,
      random: mulberry32(11),
      concurrency: 1,
      now: () => 5,
    });
    expect(result).toMatchObject({ generated: 4, fallbacks: 0, failed: 0 });
    expect(store.size).toBe(4);
    expect(store.list('keeper').map((line) => line.text)).toEqual(['North wind tonight.', 'Fresh bread at dawn.']);
    expect(store.list('smith', 'day-1')).toHaveLength(2);
    expect(store.list('smith', 'day-2')).toHaveLength(0);
    for (const line of [...store.list('keeper'), ...store.list('smith')]) {
      expect(line.tagIds).toHaveLength(2);
      expect(line.grants.length).toBeLessThanOrEqual(1);
      expect(line.grants).toEqual(pool.filter((tag) => line.tagIds.includes(tag.id) && tag.grant).map((tag) => tag.grant));
    }
    expect(result.attempts.filter((attempt) => attempt.outcome === 'stored')).toHaveLength(4);
    expect(result.attempts.every((attempt) => !('text' in attempt))).toBe(true);
  });

  it('draws the same tags whatever the concurrency', async () => {
    const run = async (concurrency: number) => {
      const store = new MemoryAmbientLineStore();
      let n = 0;
      const unique: ExperienceReasoningProvider = {
        descriptor: { id: 'u', kind: 'reasoning', locality: 'local' },
        async *generate() {
          n += 1;
          await new Promise((resolve) => setTimeout(resolve, (n * 7) % 5));
          yield { type: 'text_delta', delta: `Line number ${n} ${'abcdefgh'[n % 8]}` };
        },
      };
      await pregenerateAmbientLines({
        speakers: [plan('a'), plan('b'), plan('c')],
        scope: 's',
        reasoning: [unique],
        store,
        random: mulberry32(42),
        concurrency,
        repeatThreshold: 1,
      });
      return ['a', 'b', 'c'].map((speaker) => store.list(speaker).map((line) => line.tagIds.join('+')).sort());
    };
    expect(await run(3)).toEqual(await run(1));
  });

  it('keeps going when one speaker fails', async () => {
    const store = new MemoryAmbientLineStore();
    const result = await pregenerateAmbientLines({
      speakers: [
        plan('broken', { request: () => { throw new Error('no prompt'); } }),
        plan('keeper'),
      ],
      scope: 'day-1',
      reasoning: [model('m', { texts: ['North wind tonight.', 'Fresh bread at dawn.'] })],
      store,
      random: mulberry32(1),
    });
    expect(result).toMatchObject({ generated: 2, fallbacks: 0, failed: 2 });
    expect(result.attempts.filter((attempt) => attempt.speakerId === 'broken')).toEqual([
      { speakerId: 'broken', stage: 'request', outcome: 'failed', detail: 'no prompt' },
      { speakerId: 'broken', stage: 'request', outcome: 'failed', detail: 'no prompt' },
    ]);
    expect(store.list('keeper')).toHaveLength(2);
  });

  it('records store failures without stopping the batch', async () => {
    const lines: AmbientLine[] = [];
    const store: AmbientLineStore = {
      list: (speakerId) => {
        if (speakerId === 'offline') throw new Error('store offline');
        return lines.filter((line) => line.speakerId === speakerId);
      },
      put: async (line) => {
        if (line.text.includes('reject')) throw new Error('write refused');
        lines.push(line);
      },
    };
    const result = await pregenerateAmbientLines({
      speakers: [plan('offline'), plan('keeper')],
      scope: 'day-1',
      reasoning: [model('m', { texts: ['Please reject this one.', 'Fresh bread at dawn.'] })],
      store,
      random: mulberry32(1),
      concurrency: 1,
    });
    expect(result).toMatchObject({ generated: 1, fallbacks: 0, failed: 3 });
    expect(result.attempts).toContainEqual({ speakerId: 'offline', stage: 'store', outcome: 'failed', detail: 'store offline' });
    expect(result.attempts).toContainEqual({ speakerId: 'keeper', stage: 'store', outcome: 'failed', detail: 'write refused' });
  });

  it('avoids repeating stored lines and lines from the same batch', async () => {
    const store = new MemoryAmbientLineStore();
    store.put({
      id: ambientLineId('keeper', 'The well is dry again.'),
      speakerId: 'keeper',
      scope: 'day-0',
      text: 'The well is dry again.',
      tagIds: [],
      grants: [],
      source: 'reasoning',
      createdAt: 0,
    });
    const result = await pregenerateAmbientLines({
      speakers: [plan('keeper', { count: 3, fallbackLine: 'Mind the step.' })],
      scope: 'day-1',
      reasoning: [model('stale', { text: 'the well is DRY again' }), model('same', { text: 'Fresh bread at dawn.' })],
      store,
      random: mulberry32(9),
    });
    expect(result).toMatchObject({ generated: 1, fallbacks: 1, failed: 1 });
    expect(store.list('keeper').map((line) => line.text)).toEqual([
      'The well is dry again.',
      'Fresh bread at dawn.',
      'Mind the step.',
    ]);
    expect(result.attempts.filter((attempt) => attempt.detail === 'repeated line').length).toBeGreaterThanOrEqual(3);
  });

  it('records a failed draw for that speaker only', async () => {
    const store = new MemoryAmbientLineStore();
    const result = await pregenerateAmbientLines({
      speakers: [
        plan('picky', { prefer: () => -1 }),
        plan('keeper', { count: 1 }),
      ],
      scope: 'day-1',
      reasoning: [model('m', { text: 'Fresh bread at dawn.' })],
      store,
      random: mulberry32(2),
    });
    expect(result).toMatchObject({ generated: 1, failed: 2 });
    expect(result.attempts[0]).toMatchObject({ speakerId: 'picky', stage: 'draw', outcome: 'failed' });
  });

  it('validates the plan and stops on abort', async () => {
    const store = new MemoryAmbientLineStore();
    const common = { scope: 's', reasoning: [], store, random: () => 0 };
    await expect(pregenerateAmbientLines({ ...common, speakers: [plan('a'), plan('a')] })).rejects.toThrow('repeated');
    await expect(pregenerateAmbientLines({ ...common, speakers: [plan('a', { count: -1 })] })).rejects.toThrow('count');
    await expect(pregenerateAmbientLines({ ...common, speakers: [], concurrency: 0 })).rejects.toThrow('concurrency');
    const controller = new AbortController();
    const pending = pregenerateAmbientLines({
      ...common,
      speakers: [plan('a')],
      reasoning: [model('slow', 'hang')],
      signal: controller.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.abort(new Error('shutting down'));
    await expect(pending).rejects.toThrow('shutting down');
  });
});

describe('pickUnseenAmbientLine', () => {
  const line = (id: string, scope: string, createdAt: number): AmbientLine => ({
    id, speakerId: 'keeper', scope, text: id, tagIds: [], grants: [], source: 'reasoning', createdAt,
  });
  const lines = [line('a', 'day-1', 1), line('b', 'day-1', 2), line('c', 'day-2', 3), line('d', 'day-2', 4)];

  it('returns undefined when every line was seen', () => {
    expect(pickUnseenAmbientLine(lines, { hasSeen: () => true, random: () => 0 })).toBeUndefined();
    expect(pickUnseenAmbientLine([], { hasSeen: () => false, random: () => 0 })).toBeUndefined();
  });

  it('picks only unseen lines', () => {
    const seen = new Set(['a', 'b', 'c']);
    for (const r of [0, 0.5, 0.99]) {
      expect(pickUnseenAmbientLine(lines, { hasSeen: (id) => seen.has(id), random: () => r })?.id).toBe('d');
    }
    expect(pickUnseenAmbientLine(lines, { hasSeen: () => false, random: () => 0.99 })?.id).toBe('d');
    expect(pickUnseenAmbientLine(lines, { hasSeen: () => false, random: () => 0 })?.id).toBe('a');
  });

  it('prefers the requested scope, then the newest other scope', () => {
    const hasSeen = (id: string) => id === 'c';
    expect(pickUnseenAmbientLine(lines, { hasSeen, random: () => 0, scope: 'day-1' })?.id).toBe('a');
    expect(pickUnseenAmbientLine(lines, { hasSeen, random: () => 0, scope: 'day-2' })?.id).toBe('d');
    expect(pickUnseenAmbientLine(lines, { hasSeen, random: () => 0, scope: 'day-9' })?.id).toBe('d');
    expect(pickUnseenAmbientLine(lines, { hasSeen: (id) => id !== 'a', random: () => 0, scope: 'day-9' })?.id)
      .toBe('a');
  });

  it('validates its options', () => {
    expect(() => pickUnseenAmbientLine(lines, { hasSeen: () => false, random: () => 1 })).toThrow('[0, 1)');
  });
});
