import { describe, expect, it } from 'vitest';
import type {
  ExperienceAudioFrame,
  ExperienceReasoningProvider,
  ExperienceReasoningRequest,
  ExperienceSpeechSynthesisProvider,
  ExperienceSpeechSynthesisRequest,
} from '../src/experience-providers.js';
import {
  MemoryNarrationAudioCache,
  finalizeNarration,
  isFinalizedNarration,
  narrationCacheKeyString,
  pinNarrationText,
  runNarrationPipeline,
  synthesizeNarration,
  type FinalizedNarration,
  type NarrationAdmission,
  type NarrationAudioCache,
} from '../src/narration.js';
import type { DirectPlaybackSpeechSynthesisProvider } from '../src/speech-providers.js';

const request: ExperienceReasoningRequest = {
  messages: [{ role: 'system', content: 'Describe the scene.' }, { role: 'user', content: 'A quiet harbor.' }],
  maxOutputTokens: 120,
};

type Behavior = { text: string } | 'throw' | 'hang' | 'partial-then-throw';

function model(id: string, behavior: Behavior, calls: string[] = []): ExperienceReasoningProvider {
  return {
    descriptor: { id, kind: 'reasoning', locality: 'cloud' },
    async *generate(_request, signal) {
      calls.push(id);
      if (behavior === 'throw') throw new Error(`${id} is down`);
      if (behavior === 'partial-then-throw') {
        yield { type: 'text_delta', delta: 'half a sen' };
        throw new Error(`${id} dropped`);
      }
      if (behavior === 'hang') {
        await new Promise<void>((resolve) => signal?.addEventListener('abort', () => resolve(), { once: true }));
        signal?.throwIfAborted();
        return;
      }
      yield { type: 'text_delta', delta: behavior.text };
      yield { type: 'completed' };
    },
  };
}

function tts(
  id: string,
  behavior: 'ok' | 'throw' | 'empty' | 'hang' | 'mixed',
  heard: ExperienceSpeechSynthesisRequest[] = [],
): ExperienceSpeechSynthesisProvider {
  return {
    descriptor: { id, kind: 'speech_synthesis', locality: 'cloud' },
    async *synthesize(speechRequest, signal): AsyncGenerator<ExperienceAudioFrame> {
      heard.push(speechRequest);
      if (behavior === 'throw') throw new Error(`${id} refused`);
      if (behavior === 'empty') return;
      if (behavior === 'hang') {
        await new Promise<void>((resolve) => signal?.addEventListener('abort', () => resolve(), { once: true }));
        signal?.throwIfAborted();
        return;
      }
      yield { pcm16: new Uint8Array([1, 2]), sampleRate: 24000, channels: 1 };
      yield behavior === 'mixed'
        ? { pcm16: new Uint8Array([3, 4]), sampleRate: 16000, channels: 1 }
        : { pcm16: new Uint8Array([3, 4]), sampleRate: 24000, channels: 1 };
    },
  };
}

function direct(id: string, heard: string[]): DirectPlaybackSpeechSynthesisProvider {
  return {
    descriptor: { id, kind: 'speech_synthesis', locality: 'local' },
    playsDirectly: true,
    async *synthesize(speechRequest) {
      heard.push(speechRequest.text);
    },
  };
}

describe('finalizeNarration', () => {
  it('uses the first reasoning provider that answers and records the ones it skipped', async () => {
    const calls: string[] = [];
    const result = await finalizeNarration({
      reasoning: [
        model('hosted', 'throw', calls),
        model('partial', 'partial-then-throw', calls),
        model('local', { text: '  Gulls circle the quiet harbor.  ' }, calls),
        model('never', { text: 'unused' }, calls),
      ],
      request,
      fallbackLine: 'Prewritten line.',
    });
    expect(calls).toEqual(['hosted', 'partial', 'local']);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.narration.text).toBe('Gulls circle the quiet harbor.');
    expect(result.narration.source).toEqual({ stage: 'reasoning', providerId: 'local' });
    expect(isFinalizedNarration(result.narration)).toBe(true);
    expect(result.attempts).toEqual([
      { stage: 'reasoning', providerId: 'hosted', outcome: 'failed', detail: 'hosted is down' },
      { stage: 'reasoning', providerId: 'partial', outcome: 'failed', detail: 'partial dropped' },
      { stage: 'reasoning', providerId: 'local', outcome: 'served' },
    ]);
  });

  it('falls back to the product line after timeouts, empty, too long, and rejected text', async () => {
    const result = await finalizeNarration({
      reasoning: [
        model('slow', 'hang'),
        model('blank', { text: '   ' }),
        model('long', { text: 'x'.repeat(30) }),
        model('off-style', { text: 'TITLE: something' }),
      ],
      request,
      maxLength: 20,
      accept: (text) => !text.startsWith('TITLE'),
      providerTimeoutMs: 10,
      fallbackLine: async () => 'The tide turns.',
    });
    expect(result.ok && result.narration).toMatchObject({ text: 'The tide turns.', source: { stage: 'fallback' } });
    expect(result.attempts.map((attempt) => `${attempt.providerId ?? attempt.stage}:${attempt.outcome}`)).toEqual([
      'slow:timeout',
      'blank:empty',
      'long:rejected',
      'off-style:rejected',
      'fallback:served',
    ]);
  });

  it('reports no text when every provider and the fallback fail', async () => {
    const empty = await finalizeNarration({ reasoning: [model('a', 'throw')], request, fallbackLine: ' ' });
    expect(empty).toEqual({
      ok: false,
      attempts: [
        { stage: 'reasoning', providerId: 'a', outcome: 'failed', detail: 'a is down' },
        { stage: 'fallback', outcome: 'empty' },
      ],
    });
    const thrown = await finalizeNarration({ fallbackLine: () => { throw new Error('no line'); } });
    expect(thrown).toEqual({ ok: false, attempts: [{ stage: 'fallback', outcome: 'failed', detail: 'no line' }] });
    expect(await finalizeNarration({})).toEqual({ ok: false, attempts: [] });
  });

  it('stops on caller abort instead of falling back', async () => {
    const controller = new AbortController();
    const calls: string[] = [];
    const pending = finalizeNarration({
      reasoning: [model('slow', 'hang', calls), model('next', { text: 'unused' }, calls)],
      request,
      fallbackLine: 'unused',
      signal: controller.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.abort(new Error('scene changed'));
    await expect(pending).rejects.toThrow('scene changed');
    expect(calls).toEqual(['slow']);
  });

  it('moves on when a provider ignores its signal', async () => {
    const stubborn: ExperienceReasoningProvider = {
      descriptor: { id: 'stubborn', kind: 'reasoning', locality: 'local' },
      async *generate() {
        await new Promise(() => undefined);
      },
    };
    const result = await finalizeNarration({
      reasoning: [stubborn, model('next', { text: 'Second try.' })],
      request,
      providerTimeoutMs: 5,
    });
    expect(result.ok && result.narration.source).toEqual({ stage: 'reasoning', providerId: 'next' });
  });

  it('lets an admission hook skip a provider as busy', async () => {
    const admit: NarrationAdmission = async (stage, providerId, run) => (
      providerId === 'hosted' ? null : run()
    );
    const seen: string[] = [];
    const result = await finalizeNarration({
      reasoning: [model('hosted', { text: 'unused' }, seen), model('local', { text: 'Admitted.' }, seen)],
      request,
      admit,
    });
    expect(seen).toEqual(['local']);
    expect(result.attempts.map((attempt) => attempt.outcome)).toEqual(['busy', 'served']);
  });

  it('validates its options', async () => {
    await expect(finalizeNarration({ reasoning: [model('a', { text: 'x' })] }))
      .rejects.toThrow('request is required');
    await expect(finalizeNarration({ providerTimeoutMs: 0 })).rejects.toThrow('must be positive');
  });
});

describe('synthesizeNarration', () => {
  it('refuses text that was not finalized', async () => {
    const unsealed = { text: 'Unchecked text.', source: { stage: 'pinned' } } as FinalizedNarration;
    expect(isFinalizedNarration(unsealed)).toBe(false);
    await expect(synthesizeNarration(unsealed, { speech: [tts('cloud', 'ok')] }))
      .rejects.toThrow('must be finalized before synthesis');
  });

  it('pins product text, falls back across speech providers, and caches by text and voice', async () => {
    const heard: ExperienceSpeechSynthesisRequest[] = [];
    const cache = new MemoryNarrationAudioCache();
    const narration = pinNarrationText('  The bell rings twice. ');
    expect(narration).toEqual({ text: 'The bell rings twice.', source: { stage: 'pinned' } });
    const options = {
      speech: [tts('cloud-a', 'throw', heard), tts('cloud-b', 'empty', heard), tts('cloud-c', 'ok', heard)],
      voiceId: 'voice-a',
      language: 'en',
      cache,
      cacheProfile: 'v1',
    };
    const first = await synthesizeNarration(narration, options);
    expect(first.source).toEqual({ stage: 'speech', providerId: 'cloud-c', playback: 'audio' });
    expect([...first.audio?.pcm16 ?? []]).toEqual([1, 2, 3, 4]);
    expect(first.audio).toMatchObject({ sampleRate: 24000, channels: 1, providerId: 'cloud-c' });
    expect(first.attempts).toEqual([
      { stage: 'cache', outcome: 'miss' },
      { stage: 'speech', providerId: 'cloud-a', outcome: 'failed', detail: 'cloud-a refused' },
      { stage: 'speech', providerId: 'cloud-b', outcome: 'empty' },
      { stage: 'speech', providerId: 'cloud-c', outcome: 'served' },
      { stage: 'cache', providerId: 'cloud-c', outcome: 'stored' },
    ]);
    expect(heard.map((item) => item.text)).toEqual(Array(3).fill('The bell rings twice.'));
    expect(heard[0]).toEqual({ text: 'The bell rings twice.', language: 'en', voiceId: 'voice-a' });

    heard.length = 0;
    const second = await synthesizeNarration(narration, options);
    expect(heard).toEqual([]);
    expect(second.source).toEqual({ stage: 'cache' });
    expect(second.attempts).toEqual([{ stage: 'cache', providerId: 'cloud-c', outcome: 'hit' }]);
    expect([...second.audio?.pcm16 ?? []]).toEqual([1, 2, 3, 4]);

    const otherVoice = await synthesizeNarration(narration, { ...options, voiceId: 'other' });
    expect(otherVoice.attempts[0]).toEqual({ stage: 'cache', outcome: 'miss' });
    expect(cache.size).toBe(2);
  });

  it('does not cache direct playback and reports it as served directly', async () => {
    const spoken: string[] = [];
    const cache = new MemoryNarrationAudioCache();
    const result = await synthesizeNarration(pinNarrationText('Quiet now.'), {
      speech: [tts('cloud', 'mixed'), direct('browser', spoken)],
      cache,
      providerTimeoutMs: 1_000,
    });
    expect(spoken).toEqual(['Quiet now.']);
    expect(result.audio).toBeUndefined();
    expect(result.source).toEqual({ stage: 'speech', providerId: 'browser', playback: 'direct' });
    expect(result.attempts.map((attempt) => `${attempt.providerId ?? '-'}:${attempt.outcome}`)).toEqual([
      '-:miss',
      'cloud:failed',
      'browser:served',
    ]);
    expect(cache.size).toBe(0);
  });

  it('times out a slow provider, survives a broken cache, and reports none when all fail', async () => {
    const broken: NarrationAudioCache = {
      get() { throw new Error('cache offline'); },
      put() { throw new Error('cache full'); },
    };
    const served = await synthesizeNarration(pinNarrationText('Rain.'), {
      speech: [tts('slow', 'hang'), tts('cloud', 'ok')],
      cache: broken,
      providerTimeoutMs: 5,
    });
    expect(served.attempts).toEqual([
      { stage: 'cache', outcome: 'failed', detail: 'cache offline' },
      { stage: 'speech', providerId: 'slow', outcome: 'timeout' },
      { stage: 'speech', providerId: 'cloud', outcome: 'served' },
      { stage: 'cache', providerId: 'cloud', outcome: 'failed', detail: 'cache full' },
    ]);
    expect(served.audio?.providerId).toBe('cloud');

    const none = await synthesizeNarration(pinNarrationText('Rain.'), { speech: [tts('a', 'throw')] });
    expect(none).toEqual({
      source: { stage: 'none' },
      attempts: [{ stage: 'speech', providerId: 'a', outcome: 'failed', detail: 'a refused' }],
    });
  });

  it('stops on caller abort without trying later providers', async () => {
    const heard: ExperienceSpeechSynthesisRequest[] = [];
    const controller = new AbortController();
    const pending = synthesizeNarration(pinNarrationText('Wait.'), {
      speech: [tts('slow', 'hang', heard), tts('next', 'ok', heard)],
      signal: controller.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.abort(new Error('skipped'));
    await expect(pending).rejects.toThrow('skipped');
    expect(heard).toHaveLength(1);
  });

  it('returns copies so callers cannot corrupt cached audio', async () => {
    const cache = new MemoryNarrationAudioCache(1);
    const narration = pinNarrationText('Echo.');
    const first = await synthesizeNarration(narration, { speech: [tts('cloud', 'ok')], cache });
    first.audio?.pcm16.fill(0);
    const again = await synthesizeNarration(narration, { speech: [], cache });
    expect([...again.audio?.pcm16 ?? []]).toEqual([1, 2, 3, 4]);
    await synthesizeNarration(pinNarrationText('Other.'), { speech: [tts('cloud', 'ok')], cache });
    expect(cache.size).toBe(1);
    expect(cache.get({ text: 'Echo.' })).toBeUndefined();
  });

  it('builds stable cache key strings and validates pinned text', () => {
    expect(narrationCacheKeyString({ text: 'a', voiceId: 'v' }))
      .toBe('["gaos.narration.v1","a","v",null,null]');
    expect(narrationCacheKeyString({ text: 'a', language: 'en', profile: 'p' }))
      .toBe('["gaos.narration.v1","a",null,"en","p"]');
    expect(() => pinNarrationText(' ')).toThrow('must not be empty');
    expect(() => pinNarrationText('too long', 3)).toThrow('too long');
    expect(() => new MemoryNarrationAudioCache(0)).toThrow('positive integer');
  });
});

describe('runNarrationPipeline', () => {
  it('finalizes, then synthesizes exactly the final text, then caches it', async () => {
    const order: string[] = [];
    const heard: ExperienceSpeechSynthesisRequest[] = [];
    const cache = new MemoryNarrationAudioCache();
    const recordingCache: NarrationAudioCache = {
      get(key) { order.push('cache.get'); return cache.get(key); },
      put(key, audio) { order.push('cache.put'); cache.put(key, audio); },
    };
    const reasoning: ExperienceReasoningProvider = {
      descriptor: { id: 'local', kind: 'reasoning', locality: 'local' },
      async *generate() {
        order.push('reasoning');
        yield { type: 'text_delta', delta: ' Lanterns ' };
        yield { type: 'text_delta', delta: 'flicker. ' };
        yield { type: 'completed' };
      },
    };
    const speech = tts('cloud', 'ok', heard);
    const speaking: ExperienceSpeechSynthesisProvider = {
      descriptor: speech.descriptor,
      synthesize(speechRequest, signal) {
        order.push('speech');
        return speech.synthesize(speechRequest, signal);
      },
    };
    const result = await runNarrationPipeline({
      reasoning: [reasoning],
      request,
      speech: [speaking],
      cache: recordingCache,
      voiceId: 'voice-a',
    });
    expect(order).toEqual(['reasoning', 'cache.get', 'speech', 'cache.put']);
    expect(heard.map((item) => item.text)).toEqual(['Lanterns flicker.']);
    expect(result.text).toBe('Lanterns flicker.');
    expect(result.textSource).toEqual({ stage: 'reasoning', providerId: 'local' });
    expect(result.audioSource).toEqual({ stage: 'speech', providerId: 'cloud', playback: 'audio' });
    expect(result.attempts.map((attempt) => `${attempt.stage}:${attempt.outcome}`)).toEqual([
      'reasoning:served',
      'cache:miss',
      'speech:served',
      'cache:stored',
    ]);
  });

  it('never synthesizes when no text could be finalized', async () => {
    const heard: ExperienceSpeechSynthesisRequest[] = [];
    const result = await runNarrationPipeline({
      reasoning: [model('down', 'partial-then-throw')],
      request,
      speech: [tts('cloud', 'ok', heard)],
    });
    expect(heard).toEqual([]);
    expect(result).toEqual({
      audioSource: { stage: 'none' },
      attempts: [{ stage: 'reasoning', providerId: 'down', outcome: 'failed', detail: 'down dropped' }],
    });
  });

  it('speaks the fallback line and passes a separate speech deadline', async () => {
    const result = await runNarrationPipeline({
      reasoning: [model('down', 'throw')],
      request,
      fallbackLine: 'The road goes on.',
      speech: [tts('slow', 'hang'), tts('cloud', 'ok')],
      providerTimeoutMs: 1_000,
      speechTimeoutMs: 5,
    });
    expect(result.text).toBe('The road goes on.');
    expect(result.textSource).toEqual({ stage: 'fallback' });
    expect(result.audio?.providerId).toBe('cloud');
    expect(result.attempts.map((attempt) => attempt.outcome)).toEqual(['failed', 'served', 'timeout', 'served']);
  });
});
