import { describe, expect, it } from 'vitest';
import type { ExperienceAudioFrame } from '../src/experience-providers.js';
import {
  createBrowserSpeechSynthesisProvider,
  createHttpSpeechSynthesisProvider,
  isBrowserSpeechSynthesisAvailable,
  playsSpeechDirectly,
  type BrowserSpeechEnvironment,
  type BrowserSpeechUtterance,
  type BrowserSpeechVoice,
  type SpeechFetch,
} from '../src/speech-providers.js';

async function collect(frames: AsyncIterable<ExperienceAudioFrame>): Promise<ExperienceAudioFrame[]> {
  const out: ExperienceAudioFrame[] = [];
  for await (const frame of frames) out.push(frame);
  return out;
}

function streamOf(chunks: readonly number[][]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new Uint8Array(chunk));
      controller.close();
    },
  });
}

describe('HTTP speech synthesis provider', () => {
  it('posts to the stream endpoint with the key in a header and yields aligned PCM frames', async () => {
    let sent: { url: string; init: RequestInit } | undefined;
    const fetch: SpeechFetch = async (url, init) => {
      sent = { url, init };
      return new Response(streamOf([[1, 2, 3], [4, 5], [6]]), {
        headers: { 'content-type': 'application/octet-stream' },
      });
    };
    const provider = createHttpSpeechSynthesisProvider({
      id: 'cloud-tts',
      apiKey: 'secret',
      voiceId: 'default voice',
      modelId: 'model-a',
      voiceSettings: { stability: 0.5 },
      sampleRate: 16000,
      fetch,
    });
    expect(provider.descriptor).toEqual({ id: 'cloud-tts', kind: 'speech_synthesis', locality: 'cloud' });
    expect(playsSpeechDirectly(provider)).toBe(false);
    const frames = await collect(provider.synthesize({ text: 'Hello there.', language: 'en' }));
    expect(frames.map((frame) => [...frame.pcm16])).toEqual([[1, 2], [3, 4], [5, 6]]);
    expect(frames.every((frame) => frame.sampleRate === 16000 && frame.channels === 1)).toBe(true);
    expect(sent?.url).toBe(
      'https://api.elevenlabs.io/v1/text-to-speech/default%20voice/stream?output_format=pcm_16000',
    );
    const headers = sent?.init.headers as Record<string, string>;
    expect(headers['xi-api-key']).toBe('secret');
    expect(JSON.parse(String(sent?.init.body))).toEqual({
      text: 'Hello there.',
      model_id: 'model-a',
      voice_settings: { stability: 0.5 },
    });
    expect(String(sent?.init.body)).not.toContain('secret');
  });

  it('uses the request voice, an overridden base URL and header, and opt-in language', async () => {
    let sent: { url: string; init: RequestInit } | undefined;
    const fetch: SpeechFetch = async (url, init) => {
      sent = { url, init };
      return new Response(new Uint8Array([0, 0]));
    };
    const provider = createHttpSpeechSynthesisProvider({
      id: 'gateway',
      baseUrl: 'https://tts.example.test/',
      apiKey: 'k',
      apiKeyHeader: 'authorization',
      voiceId: 'fallback',
      sendLanguage: true,
      extraBody: { seed: 7 },
      fetch,
    });
    await collect(provider.synthesize({ text: 'Line', voiceId: 'chosen', language: 'de' }));
    expect(sent?.url).toBe('https://tts.example.test/v1/text-to-speech/chosen/stream?output_format=pcm_24000');
    expect((sent?.init.headers as Record<string, string>).authorization).toBe('k');
    expect(JSON.parse(String(sent?.init.body))).toEqual({ text: 'Line', language_code: 'de', seed: 7 });
  });

  it('throws on an error status, a JSON answer, or an empty body', async () => {
    const answer = (response: Response) => createHttpSpeechSynthesisProvider({
      id: 'cloud-tts', voiceId: 'v', fetch: async () => response,
    });
    await expect(collect(answer(new Response('nope', { status: 401 })).synthesize({ text: 'x' })))
      .rejects.toThrow('speech provider cloud-tts answered 401');
    await expect(collect(answer(new Response('{"detail":"bad"}', {
      headers: { 'content-type': 'application/json' },
    })).synthesize({ text: 'x' }))).rejects.toThrow('JSON instead of audio');
    await expect(collect(answer(new Response(new Uint8Array([]))).synthesize({ text: 'x' })))
      .rejects.toThrow('returned no audio');
  });

  it('passes the abort signal to fetch and validates options', async () => {
    let seen: AbortSignal | undefined;
    const provider = createHttpSpeechSynthesisProvider({
      id: 'cloud-tts',
      voiceId: 'v',
      fetch: async (_url, init) => {
        seen = init.signal ?? undefined;
        throw init.signal?.reason;
      },
    });
    const controller = new AbortController();
    controller.abort(new Error('stopped'));
    await expect(collect(provider.synthesize({ text: 'x' }, controller.signal))).rejects.toThrow('stopped');
    expect(seen).toBe(controller.signal);
    expect(() => createHttpSpeechSynthesisProvider({ id: '', voiceId: 'v' })).toThrow('id must not be empty');
    expect(() => createHttpSpeechSynthesisProvider({
      id: 'x', voiceId: 'v', sampleRate: 8000 as never,
    })).toThrow('sampleRate is unsupported');
    await expect(collect(provider.synthesize({ text: ' ' }))).rejects.toThrow('speech text must not be empty');
  });
});

class FakeUtterance implements BrowserSpeechUtterance {
  lang = '';
  rate = 1;
  pitch = 1;
  volume = 1;
  voice: BrowserSpeechVoice | null = null;
  onend: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  constructor(public text: string) {}
}

function browser(outcome: 'end' | 'error' | 'hang') {
  const spoken: FakeUtterance[] = [];
  let cancels = 0;
  const voices: BrowserSpeechVoice[] = [
    { name: 'Voice One', lang: 'en-US', voiceURI: 'uri-one' },
    { name: 'Voice Two', lang: 'en-GB', voiceURI: 'uri-two' },
  ];
  const environment: BrowserSpeechEnvironment = {
    SpeechSynthesisUtterance: FakeUtterance,
    speechSynthesis: {
      speak(utterance) {
        spoken.push(utterance as FakeUtterance);
        if (outcome === 'end') queueMicrotask(() => utterance.onend?.({}));
        if (outcome === 'error') queueMicrotask(() => utterance.onerror?.({ error: 'synthesis-failed' }));
      },
      cancel() { cancels += 1; },
      getVoices: () => voices,
    },
  };
  return { environment, spoken, cancels: () => cancels };
}

describe('browser speech synthesis provider', () => {
  it('feature-detects the injected environment', async () => {
    expect(isBrowserSpeechSynthesisAvailable({})).toBe(false);
    expect(isBrowserSpeechSynthesisAvailable(browser('end').environment)).toBe(true);
    const missing = createBrowserSpeechSynthesisProvider({ id: 'browser', environment: {} });
    expect(await missing.health?.()).toBe('unavailable');
    await expect(collect(missing.synthesize({ text: 'x' }))).rejects.toThrow('is not available here');
  });

  it('speaks directly, yields no frames, and applies voice and language choices', async () => {
    const fake = browser('end');
    const provider = createBrowserSpeechSynthesisProvider({
      id: 'browser',
      environment: fake.environment,
      language: 'en-GB',
      rate: 0.9,
      pickVoice: (voices) => voices.find((voice) => voice.lang === 'en-GB'),
    });
    expect(playsSpeechDirectly(provider)).toBe(true);
    expect(provider.descriptor.locality).toBe('local');
    expect(await provider.health?.()).toBe('available');
    expect(await collect(provider.synthesize({ text: 'First' }))).toEqual([]);
    expect(await collect(provider.synthesize({ text: 'Second', voiceId: 'Voice One', language: 'en-US' })))
      .toEqual([]);
    expect(fake.spoken.map((u) => [u.text, u.lang, u.rate, u.voice?.name])).toEqual([
      ['First', 'en-GB', 0.9, 'Voice Two'],
      ['Second', 'en-US', 0.9, 'Voice One'],
    ]);
  });

  it('rejects on a browser error and cancels speaking on abort', async () => {
    const failing = createBrowserSpeechSynthesisProvider({ id: 'browser', environment: browser('error').environment });
    await expect(collect(failing.synthesize({ text: 'x' }))).rejects.toThrow('failed: synthesis-failed');

    const hanging = browser('hang');
    const provider = createBrowserSpeechSynthesisProvider({ id: 'browser', environment: hanging.environment });
    const controller = new AbortController();
    const pending = collect(provider.synthesize({ text: 'long line' }, controller.signal));
    await Promise.resolve();
    controller.abort(new Error('interrupted'));
    await expect(pending).rejects.toThrow('interrupted');
    expect(hanging.cancels()).toBe(1);
  });
});
