import type {
  ExperienceAudioFrame,
  ExperienceSpeechSynthesisProvider,
  ExperienceSpeechSynthesisRequest,
} from './experience-providers.js';
import type { JsonObject } from './protocol.js';

/**
 * Concrete speech-synthesis providers. A cloud adapter returns PCM frames for
 * the product to play or cache; a browser adapter speaks directly and returns
 * no frames. Keys stay with the host: pass them only where the code runs on a
 * server you control.
 */

export type SpeechFetch = (input: string, init: RequestInit) => Promise<Response>;

/**
 * A speech provider that plays audio itself (for example the browser's
 * `speechSynthesis`) instead of yielding PCM frames. Its `synthesize()` yields
 * nothing and settles when speaking ends, fails, or is aborted.
 */
export interface DirectPlaybackSpeechSynthesisProvider extends ExperienceSpeechSynthesisProvider {
  readonly playsDirectly: true;
}

/** True when a provider plays audio itself and yields no frames. */
export function playsSpeechDirectly(
  provider: ExperienceSpeechSynthesisProvider,
): provider is DirectPlaybackSpeechSynthesisProvider {
  return (provider as Partial<DirectPlaybackSpeechSynthesisProvider>).playsDirectly === true;
}

function assertText(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`${label} must not be empty`);
  }
}

function fetcher(custom: SpeechFetch | undefined): SpeechFetch {
  if (custom !== undefined) return custom;
  if (typeof globalThis.fetch !== 'function') throw new Error('no fetch implementation is available');
  return (input, init) => globalThis.fetch(input, init);
}

export const HTTP_SPEECH_SAMPLE_RATES = [16000, 22050, 24000, 44100] as const;
export type HttpSpeechSampleRate = typeof HTTP_SPEECH_SAMPLE_RATES[number];

export interface HttpSpeechSynthesisOptions {
  id: string;
  label?: string;
  /** API host. Defaults to ElevenLabs' public API, https://api.elevenlabs.io. */
  baseUrl?: string;
  apiKey?: string;
  /** Header that carries `apiKey`. Defaults to `xi-api-key`. */
  apiKeyHeader?: string;
  /** Voice used when a request names none. */
  voiceId: string;
  /** Model id sent as `model_id`, for example `eleven_multilingual_v2`. */
  modelId?: string;
  /** Sent as `voice_settings`. */
  voiceSettings?: JsonObject;
  /** Raw PCM rate requested through `output_format=pcm_<rate>`. Defaults to 24000. */
  sampleRate?: HttpSpeechSampleRate;
  /**
   * Send `request.language` as `language_code`. Off by default because some
   * models reject a language code.
   */
  sendLanguage?: boolean;
  headers?: Readonly<Record<string, string>>;
  /** Extra JSON fields merged into every request body. */
  extraBody?: JsonObject;
  fetch?: SpeechFetch;
}

/**
 * ElevenLabs-style HTTP text to speech: `POST {baseUrl}/v1/text-to-speech/{voice}/stream`
 * with `output_format=pcm_<rate>`. Yields mono 16-bit PCM frames as the body
 * arrives. Throws on a non-OK answer, a JSON answer, or an empty body.
 */
export function createHttpSpeechSynthesisProvider(
  options: HttpSpeechSynthesisOptions,
): ExperienceSpeechSynthesisProvider {
  assertText(options.id, 'speech provider id');
  assertText(options.voiceId, 'speech provider voiceId');
  const sampleRate = options.sampleRate ?? 24000;
  if (!HTTP_SPEECH_SAMPLE_RATES.includes(sampleRate)) {
    throw new RangeError('speech provider sampleRate is unsupported');
  }
  const base = (options.baseUrl ?? 'https://api.elevenlabs.io').replace(/\/+$/, '');
  assertText(base, 'speech provider baseUrl');
  const post = fetcher(options.fetch);
  const keyHeader = options.apiKeyHeader ?? 'xi-api-key';
  return {
    descriptor: {
      id: options.id,
      kind: 'speech_synthesis',
      locality: 'cloud',
      ...(options.label === undefined ? {} : { label: options.label }),
    },
    async *synthesize(request: ExperienceSpeechSynthesisRequest, signal?: AbortSignal) {
      assertText(request.text, 'speech text');
      const voice = request.voiceId ?? options.voiceId;
      assertText(voice, 'speech voiceId');
      const body: JsonObject = {
        text: request.text,
        ...(options.modelId === undefined ? {} : { model_id: options.modelId }),
        ...(options.voiceSettings === undefined ? {} : { voice_settings: options.voiceSettings }),
        ...(options.sendLanguage === true && request.language !== undefined
          ? { language_code: request.language }
          : {}),
        ...(options.extraBody ?? {}),
      };
      const url = `${base}/v1/text-to-speech/${encodeURIComponent(voice)}/stream`
        + `?output_format=pcm_${sampleRate}`;
      const response = await post(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(options.apiKey === undefined ? {} : { [keyHeader]: options.apiKey }),
          ...(options.headers ?? {}),
        },
        body: JSON.stringify(body),
        ...(signal === undefined ? {} : { signal }),
      });
      if (!response.ok) throw new Error(`speech provider ${options.id} answered ${response.status}`);
      if (response.headers.get('content-type')?.includes('json')) {
        throw new Error(`speech provider ${options.id} answered JSON instead of audio`);
      }
      let carry: number | undefined;
      let total = 0;
      const frame = (bytes: Uint8Array): ExperienceAudioFrame | undefined => {
        let chunk = bytes;
        if (carry !== undefined) {
          const joined = new Uint8Array(chunk.length + 1);
          joined[0] = carry;
          joined.set(chunk, 1);
          chunk = joined;
          carry = undefined;
        }
        if (chunk.length % 2 === 1) {
          carry = chunk[chunk.length - 1];
          chunk = chunk.subarray(0, chunk.length - 1);
        }
        if (chunk.length === 0) return undefined;
        total += chunk.length;
        return { pcm16: chunk, sampleRate, channels: 1 };
      };
      if (response.body) {
        const reader = response.body.getReader();
        try {
          for (;;) {
            signal?.throwIfAborted();
            const { done, value } = await reader.read();
            if (done) break;
            const next = frame(value);
            if (next !== undefined) yield next;
          }
        } finally {
          reader.releaseLock();
        }
      } else {
        const next = frame(new Uint8Array(await response.arrayBuffer()));
        if (next !== undefined) yield next;
      }
      if (total === 0) throw new Error(`speech provider ${options.id} returned no audio`);
    },
  };
}

/** Structural subset of the browser `SpeechSynthesisVoice`. */
export interface BrowserSpeechVoice {
  readonly name: string;
  readonly lang: string;
  readonly voiceURI: string;
}

/** Structural subset of the browser `SpeechSynthesisUtterance`. */
export interface BrowserSpeechUtterance {
  text: string;
  lang: string;
  rate: number;
  pitch: number;
  volume: number;
  voice: BrowserSpeechVoice | null;
  onend: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
}

/** Structural subset of the browser `speechSynthesis` object. */
export interface BrowserSpeechSynthesis {
  speak(utterance: BrowserSpeechUtterance): void;
  cancel(): void;
  getVoices(): readonly BrowserSpeechVoice[];
}

export type BrowserSpeechUtteranceConstructor = new (text: string) => BrowserSpeechUtterance;

/** Where the browser adapter looks for `speechSynthesis`. Defaults to `globalThis`. */
export interface BrowserSpeechEnvironment {
  speechSynthesis?: BrowserSpeechSynthesis;
  SpeechSynthesisUtterance?: BrowserSpeechUtteranceConstructor;
}

/** Feature-detect browser speech synthesis without touching it. */
export function isBrowserSpeechSynthesisAvailable(
  environment: BrowserSpeechEnvironment = globalThis as BrowserSpeechEnvironment,
): boolean {
  const synthesis = environment.speechSynthesis;
  return typeof environment.SpeechSynthesisUtterance === 'function'
    && synthesis !== null
    && typeof synthesis === 'object'
    && typeof synthesis.speak === 'function'
    && typeof synthesis.cancel === 'function';
}

export interface BrowserSpeechSynthesisOptions {
  id: string;
  label?: string;
  /** Injected for tests or non-window hosts. Defaults to `globalThis`. */
  environment?: BrowserSpeechEnvironment;
  /** Language used when a request names none, for example `en-GB`. */
  language?: string;
  rate?: number;
  pitch?: number;
  volume?: number;
  /**
   * Product voice choice when `request.voiceId` matches no voice by `voiceURI`
   * or `name`. Return undefined to let the browser choose.
   */
  pickVoice?(
    voices: readonly BrowserSpeechVoice[],
    request: ExperienceSpeechSynthesisRequest,
  ): BrowserSpeechVoice | undefined;
}

/**
 * Browser `speechSynthesis` as a direct-playback provider. It speaks the text
 * and yields no frames; `synthesize()` completes when speaking ends and throws
 * when the browser reports an error or the API is missing. Aborting calls
 * `speechSynthesis.cancel()`, which also clears other queued utterances.
 */
export function createBrowserSpeechSynthesisProvider(
  options: BrowserSpeechSynthesisOptions,
): DirectPlaybackSpeechSynthesisProvider {
  assertText(options.id, 'speech provider id');
  const environment = (): BrowserSpeechEnvironment => (
    options.environment ?? globalThis as BrowserSpeechEnvironment
  );
  return {
    descriptor: {
      id: options.id,
      kind: 'speech_synthesis',
      locality: 'local',
      ...(options.label === undefined ? {} : { label: options.label }),
    },
    playsDirectly: true,
    async health() {
      return isBrowserSpeechSynthesisAvailable(environment()) ? 'available' : 'unavailable';
    },
    async *synthesize(request: ExperienceSpeechSynthesisRequest, signal?: AbortSignal) {
      assertText(request.text, 'speech text');
      const env = environment();
      if (!isBrowserSpeechSynthesisAvailable(env)) {
        throw new Error(`speech provider ${options.id} is not available here`);
      }
      const synthesis = env.speechSynthesis as BrowserSpeechSynthesis;
      const Utterance = env.SpeechSynthesisUtterance as BrowserSpeechUtteranceConstructor;
      signal?.throwIfAborted();
      const utterance = new Utterance(request.text);
      const language = request.language ?? options.language;
      if (language !== undefined) utterance.lang = language;
      if (options.rate !== undefined) utterance.rate = options.rate;
      if (options.pitch !== undefined) utterance.pitch = options.pitch;
      if (options.volume !== undefined) utterance.volume = options.volume;
      const voices = synthesis.getVoices?.() ?? [];
      const named = request.voiceId === undefined
        ? undefined
        : voices.find((voice) => voice.voiceURI === request.voiceId || voice.name === request.voiceId);
      const voice = named ?? options.pickVoice?.(voices, request);
      if (voice !== undefined) utterance.voice = voice;
      await new Promise<void>((resolve, reject) => {
        const stop = () => {
          synthesis.cancel();
          reject(signal?.reason);
        };
        utterance.onend = () => {
          signal?.removeEventListener('abort', stop);
          resolve();
        };
        utterance.onerror = (event: unknown) => {
          signal?.removeEventListener('abort', stop);
          const code = (event as { error?: unknown } | null)?.error;
          reject(new Error(
            `speech provider ${options.id} failed${typeof code === 'string' ? `: ${code}` : ''}`,
          ));
        };
        signal?.addEventListener('abort', stop, { once: true });
        synthesis.speak(utterance);
      });
    },
  };
}
