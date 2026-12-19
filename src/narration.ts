import type {
  ExperienceAudioFrame,
  ExperienceReasoningProvider,
  ExperienceReasoningRequest,
  ExperienceSpeechSynthesisProvider,
} from './experience-providers.js';
import { playsSpeechDirectly } from './speech-providers.js';

/**
 * Narration pipeline with a fixed order: finalize the text, then synthesize
 * that exact text, then cache the audio. Wording, prompts, voices, and
 * provider order stay with the product.
 */

export type NarrationStage = 'reasoning' | 'fallback' | 'pinned' | 'cache' | 'speech';

export type NarrationAttemptOutcome =
  /** The stage produced the value the pipeline used. */
  | 'served'
  /** The provider threw or answered an error. */
  | 'failed'
  /** The per-provider deadline passed. */
  | 'timeout'
  /** The provider finished without usable output. */
  | 'empty'
  /** The text failed `accept` or `maxLength`. */
  | 'rejected'
  /** The product's admission hook declined (for example a full generation lease). */
  | 'busy'
  | 'hit'
  | 'miss'
  | 'stored';

/** One step the pipeline took, in order. Contains no narration text. */
export interface NarrationAttempt {
  stage: NarrationStage;
  providerId?: string;
  outcome: NarrationAttemptOutcome;
  detail?: string;
}

export type NarrationTextSource =
  | { stage: 'reasoning'; providerId: string }
  | { stage: 'fallback' }
  | { stage: 'pinned' };

/**
 * Text that has passed the finalize stage. Only `finalizeNarration()` and
 * `pinNarrationText()` create one; synthesis refuses anything else.
 */
export interface FinalizedNarration {
  readonly text: string;
  readonly source: NarrationTextSource;
}

/**
 * Optional product gate around each provider call, for example a generation
 * lease. Resolve `null` to skip the provider as busy.
 */
export type NarrationAdmission = <T>(
  stage: 'reasoning' | 'speech',
  providerId: string,
  run: () => Promise<T>,
) => Promise<T | null>;

export interface NarrationTextOptions {
  /** Tried in order. Partial output from a failed provider is discarded. */
  reasoning?: readonly ExperienceReasoningProvider[];
  /** Product-authored messages. Required when `reasoning` is not empty. */
  request?: ExperienceReasoningRequest;
  /** Product-written line used when no reasoning provider serves. */
  fallbackLine?: string | (() => string | undefined | Promise<string | undefined>);
  /** Product validation for model text, applied after trimming. */
  accept?(text: string): boolean;
  /** Longest accepted text, in UTF-16 units. Defaults to 1000. */
  maxLength?: number;
  /** Deadline for each reasoning provider. */
  providerTimeoutMs?: number;
  admit?: NarrationAdmission;
  /** Aborting stops the whole pipeline with the signal's reason. */
  signal?: AbortSignal;
}

export type NarrationTextResult =
  | { ok: true; narration: FinalizedNarration; attempts: readonly NarrationAttempt[] }
  | { ok: false; attempts: readonly NarrationAttempt[] };

/** Audio as the pipeline returns and caches it: one PCM block. */
export interface NarrationAudio extends ExperienceAudioFrame {
  /** Provider that synthesized it. */
  providerId: string;
}

/** Cache identity: the final text plus everything that changes the sound. */
export interface NarrationCacheKey {
  text: string;
  voiceId?: string;
  language?: string;
  /** Product version of voice settings or model, for example `voice-v2`. */
  profile?: string;
}

/** Product-supplied audio cache. Errors are recorded and never fail the pipeline. */
export interface NarrationAudioCache {
  get(key: NarrationCacheKey, signal?: AbortSignal):
    NarrationAudio | undefined | Promise<NarrationAudio | undefined>;
  put(key: NarrationCacheKey, audio: NarrationAudio): void | Promise<void>;
}

export interface NarrationSpeechOptions {
  /** Tried in order. */
  speech: readonly ExperienceSpeechSynthesisProvider[];
  voiceId?: string;
  language?: string;
  cache?: NarrationAudioCache;
  /** Added to the cache key. */
  cacheProfile?: string;
  /**
   * Deadline for each frame-producing speech provider. Direct-playback
   * providers are not timed because speaking takes as long as the line.
   */
  providerTimeoutMs?: number;
  admit?: NarrationAdmission;
  signal?: AbortSignal;
}

export type NarrationAudioSource =
  | { stage: 'cache' }
  | { stage: 'speech'; providerId: string; playback: 'audio' | 'direct' }
  | { stage: 'none' };

export interface NarrationSpeechResult {
  /** Present for a cache hit or a frame-producing provider. */
  audio?: NarrationAudio;
  source: NarrationAudioSource;
  attempts: readonly NarrationAttempt[];
}

export interface NarrationPipelineOptions
  extends NarrationTextOptions, Omit<NarrationSpeechOptions, 'providerTimeoutMs' | 'signal' | 'admit'> {
  /** Deadline for each frame-producing speech provider. Defaults to `providerTimeoutMs`. */
  speechTimeoutMs?: number;
}

export interface NarrationPipelineResult {
  /** The finalized text, absent when nothing could be finalized. */
  text?: string;
  textSource?: NarrationTextSource;
  audio?: NarrationAudio;
  audioSource: NarrationAudioSource;
  attempts: readonly NarrationAttempt[];
}

const finalized = new WeakSet<object>();

function seal(text: string, source: NarrationTextSource): FinalizedNarration {
  const narration = Object.freeze({ text, source: Object.freeze({ ...source }) });
  finalized.add(narration);
  return narration;
}

function positive(value: number | undefined, label: string): void {
  if (value !== undefined && (!Number.isFinite(value) || value <= 0)) {
    throw new RangeError(`${label} must be positive`);
  }
}

function errorDetail(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return typeof error === 'string' && error ? error : 'unknown error';
}

class ProviderTimeout extends Error {
  constructor() {
    super('provider timed out');
  }
}

function linked(signal: AbortSignal | undefined, ms: number | undefined): {
  signal: AbortSignal;
  dispose(): void;
} {
  const controller = new AbortController();
  const timer = ms === undefined
    ? undefined
    : setTimeout(() => controller.abort(new ProviderTimeout()), ms);
  const forward = () => controller.abort(signal?.reason);
  if (signal?.aborted) forward();
  else signal?.addEventListener('abort', forward, { once: true });
  return {
    signal: controller.signal,
    dispose() {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener('abort', forward);
    },
  };
}

/** Settle as soon as `signal` aborts, even if `work` ignores it. */
function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    work.catch(() => undefined);
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
    work.then(
      (value) => { signal.removeEventListener('abort', stop); resolve(value); },
      (error: unknown) => { signal.removeEventListener('abort', stop); reject(error); },
    );
  });
}

type Attempted<T> =
  | { ok: true; value: T }
  | { ok: false; outcome: 'failed' | 'timeout' | 'busy'; detail?: string };

/** Run one provider call under the caller signal, a deadline, and admission. */
async function attempt<T>(
  stage: 'reasoning' | 'speech',
  providerId: string,
  callerSignal: AbortSignal | undefined,
  timeoutMs: number | undefined,
  admit: NarrationAdmission | undefined,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<Attempted<T>> {
  callerSignal?.throwIfAborted();
  const deadline = linked(callerSignal, timeoutMs);
  try {
    const run = () => abortable(work(deadline.signal), deadline.signal);
    if (admit === undefined) return { ok: true, value: await run() };
    const admitted = await admit(stage, providerId, async () => ({ value: await run() }));
    return admitted === null ? { ok: false, outcome: 'busy' } : { ok: true, value: admitted.value };
  } catch (error) {
    if (callerSignal?.aborted) throw callerSignal.reason;
    if (deadline.signal.reason instanceof ProviderTimeout) return { ok: false, outcome: 'timeout' };
    return { ok: false, outcome: 'failed', detail: errorDetail(error) };
  } finally {
    deadline.dispose();
  }
}

/**
 * Mark text the product already fixed (for example a line pinned in room
 * state by an earlier `finalizeNarration()`) as final so it can be spoken.
 */
export function pinNarrationText(text: string, maxLength = 1000): FinalizedNarration {
  positive(maxLength, 'narration maxLength');
  if (typeof text !== 'string' || text.trim().length === 0) {
    throw new TypeError('pinned narration text must not be empty');
  }
  const trimmed = text.trim();
  if (trimmed.length > maxLength) throw new RangeError('pinned narration text is too long');
  return seal(trimmed, { stage: 'pinned' });
}

/** True for a value created by `finalizeNarration()` or `pinNarrationText()`. */
export function isFinalizedNarration(value: unknown): value is FinalizedNarration {
  return typeof value === 'object' && value !== null && finalized.has(value);
}

/**
 * Finalize narration text: each reasoning provider in order, then the
 * product's fallback line. Resolves `{ ok: false }` when neither yields text.
 * Rejects with the caller signal's reason when it aborts.
 */
export async function finalizeNarration(options: NarrationTextOptions): Promise<NarrationTextResult> {
  const providers = options.reasoning ?? [];
  const maxLength = options.maxLength ?? 1000;
  positive(maxLength, 'narration maxLength');
  positive(options.providerTimeoutMs, 'narration providerTimeoutMs');
  if (providers.length > 0 && options.request === undefined) {
    throw new TypeError('narration request is required with reasoning providers');
  }
  const attempts: NarrationAttempt[] = [];
  const done = (narration: FinalizedNarration): NarrationTextResult => (
    { ok: true, narration, attempts: Object.freeze(attempts) }
  );
  for (const provider of providers) {
    const providerId = provider.descriptor.id;
    const result = await attempt('reasoning', providerId, options.signal, options.providerTimeoutMs,
      options.admit, async (signal) => {
        let text = '';
        for await (const event of provider.generate(options.request as ExperienceReasoningRequest, signal)) {
          signal.throwIfAborted();
          if (event.type === 'text_delta') text += event.delta;
        }
        return text.trim();
      });
    if (!result.ok) {
      attempts.push({
        stage: 'reasoning',
        providerId,
        outcome: result.outcome,
        ...(result.detail === undefined ? {} : { detail: result.detail }),
      });
      continue;
    }
    if (!result.value) {
      attempts.push({ stage: 'reasoning', providerId, outcome: 'empty' });
      continue;
    }
    if (result.value.length > maxLength) {
      attempts.push({ stage: 'reasoning', providerId, outcome: 'rejected', detail: 'too long' });
      continue;
    }
    let accepted: boolean;
    try {
      accepted = options.accept?.(result.value) ?? true;
    } catch (error) {
      attempts.push({ stage: 'reasoning', providerId, outcome: 'rejected', detail: errorDetail(error) });
      continue;
    }
    if (!accepted) {
      attempts.push({ stage: 'reasoning', providerId, outcome: 'rejected' });
      continue;
    }
    attempts.push({ stage: 'reasoning', providerId, outcome: 'served' });
    return done(seal(result.value, { stage: 'reasoning', providerId }));
  }
  if (options.fallbackLine !== undefined) {
    options.signal?.throwIfAborted();
    let line: string | undefined;
    try {
      line = typeof options.fallbackLine === 'function'
        ? await options.fallbackLine()
        : options.fallbackLine;
    } catch (error) {
      attempts.push({ stage: 'fallback', outcome: 'failed', detail: errorDetail(error) });
      return { ok: false, attempts: Object.freeze(attempts) };
    }
    options.signal?.throwIfAborted();
    const trimmed = typeof line === 'string' ? line.trim() : '';
    if (!trimmed) {
      attempts.push({ stage: 'fallback', outcome: 'empty' });
    } else if (trimmed.length > maxLength) {
      attempts.push({ stage: 'fallback', outcome: 'rejected', detail: 'too long' });
    } else {
      attempts.push({ stage: 'fallback', outcome: 'served' });
      return done(seal(trimmed, { stage: 'fallback' }));
    }
  }
  return { ok: false, attempts: Object.freeze(attempts) };
}

/** Deterministic string form of a cache key, suitable for hashing. */
export function narrationCacheKeyString(key: NarrationCacheKey): string {
  return JSON.stringify([
    'gaos.narration.v1',
    key.text,
    key.voiceId ?? null,
    key.language ?? null,
    key.profile ?? null,
  ]);
}

function copyAudio(audio: NarrationAudio): NarrationAudio {
  return {
    pcm16: audio.pcm16.slice(),
    sampleRate: audio.sampleRate,
    channels: audio.channels,
    providerId: audio.providerId,
  };
}

function validAudio(value: unknown): value is NarrationAudio {
  const audio = value as Partial<NarrationAudio> | null;
  return typeof audio === 'object' && audio !== null
    && audio.pcm16 instanceof Uint8Array && audio.pcm16.length > 0
    && typeof audio.sampleRate === 'number' && audio.sampleRate > 0
    && (audio.channels === 1 || audio.channels === 2)
    && typeof audio.providerId === 'string';
}

/** Bounded in-memory cache, least recently used first out. For tests and single processes. */
export class MemoryNarrationAudioCache implements NarrationAudioCache {
  readonly #entries = new Map<string, NarrationAudio>();
  readonly #maxEntries: number;

  constructor(maxEntries = 64) {
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
      throw new RangeError('narration cache maxEntries must be a positive integer');
    }
    this.#maxEntries = maxEntries;
  }

  get size(): number {
    return this.#entries.size;
  }

  get(key: NarrationCacheKey): NarrationAudio | undefined {
    const id = narrationCacheKeyString(key);
    const audio = this.#entries.get(id);
    if (audio === undefined) return undefined;
    this.#entries.delete(id);
    this.#entries.set(id, audio);
    return copyAudio(audio);
  }

  put(key: NarrationCacheKey, audio: NarrationAudio): void {
    const id = narrationCacheKeyString(key);
    this.#entries.delete(id);
    this.#entries.set(id, copyAudio(audio));
    while (this.#entries.size > this.#maxEntries) {
      const oldest = this.#entries.keys().next().value as string;
      this.#entries.delete(oldest);
    }
  }
}

function joinFrames(providerId: string, frames: readonly ExperienceAudioFrame[]): NarrationAudio {
  const first = frames[0] as ExperienceAudioFrame;
  let length = 0;
  for (const frame of frames) {
    if (frame.sampleRate !== first.sampleRate || frame.channels !== first.channels) {
      throw new Error('speech frames changed format mid-stream');
    }
    length += frame.pcm16.length;
  }
  const pcm16 = new Uint8Array(length);
  let offset = 0;
  for (const frame of frames) {
    pcm16.set(frame.pcm16, offset);
    offset += frame.pcm16.length;
  }
  return { pcm16, sampleRate: first.sampleRate, channels: first.channels, providerId };
}

/**
 * Speak finalized text: cache lookup, then each speech provider in order,
 * then cache the audio. Refuses text that did not come from
 * `finalizeNarration()` or `pinNarrationText()`.
 */
export async function synthesizeNarration(
  narration: FinalizedNarration,
  options: NarrationSpeechOptions,
): Promise<NarrationSpeechResult> {
  if (!isFinalizedNarration(narration)) {
    throw new TypeError('narration must be finalized before synthesis');
  }
  positive(options.providerTimeoutMs, 'narration providerTimeoutMs');
  const attempts: NarrationAttempt[] = [];
  const key: NarrationCacheKey = {
    text: narration.text,
    ...(options.voiceId === undefined ? {} : { voiceId: options.voiceId }),
    ...(options.language === undefined ? {} : { language: options.language }),
    ...(options.cacheProfile === undefined ? {} : { profile: options.cacheProfile }),
  };
  const finish = (source: NarrationAudioSource, audio?: NarrationAudio): NarrationSpeechResult => ({
    ...(audio === undefined ? {} : { audio }),
    source,
    attempts: Object.freeze(attempts),
  });

  if (options.cache !== undefined) {
    options.signal?.throwIfAborted();
    try {
      const hit = await options.cache.get(key, options.signal);
      options.signal?.throwIfAborted();
      if (validAudio(hit)) {
        attempts.push({ stage: 'cache', providerId: hit.providerId, outcome: 'hit' });
        return finish({ stage: 'cache' }, hit);
      }
      attempts.push({ stage: 'cache', outcome: 'miss' });
    } catch (error) {
      if (options.signal?.aborted) throw options.signal.reason;
      attempts.push({ stage: 'cache', outcome: 'failed', detail: errorDetail(error) });
    }
  }

  for (const provider of options.speech) {
    const providerId = provider.descriptor.id;
    const direct = playsSpeechDirectly(provider);
    const result = await attempt('speech', providerId, options.signal,
      direct ? undefined : options.providerTimeoutMs, options.admit, async (signal) => {
        const frames: ExperienceAudioFrame[] = [];
        for await (const frame of provider.synthesize({
          text: narration.text,
          ...(options.language === undefined ? {} : { language: options.language }),
          ...(options.voiceId === undefined ? {} : { voiceId: options.voiceId }),
        }, signal)) {
          signal.throwIfAborted();
          if (frame.pcm16.length > 0) frames.push(frame);
        }
        return frames;
      });
    if (!result.ok) {
      attempts.push({
        stage: 'speech',
        providerId,
        outcome: result.outcome,
        ...(result.detail === undefined ? {} : { detail: result.detail }),
      });
      continue;
    }
    if (direct) {
      attempts.push({ stage: 'speech', providerId, outcome: 'served' });
      return finish({ stage: 'speech', providerId, playback: 'direct' });
    }
    if (result.value.length === 0) {
      attempts.push({ stage: 'speech', providerId, outcome: 'empty' });
      continue;
    }
    let audio: NarrationAudio;
    try {
      audio = joinFrames(providerId, result.value);
    } catch (error) {
      attempts.push({ stage: 'speech', providerId, outcome: 'failed', detail: errorDetail(error) });
      continue;
    }
    attempts.push({ stage: 'speech', providerId, outcome: 'served' });
    if (options.cache !== undefined) {
      try {
        await options.cache.put(key, copyAudio(audio));
        attempts.push({ stage: 'cache', providerId, outcome: 'stored' });
      } catch (error) {
        attempts.push({ stage: 'cache', providerId, outcome: 'failed', detail: errorDetail(error) });
      }
    }
    return finish({ stage: 'speech', providerId, playback: 'audio' }, audio);
  }
  return finish({ stage: 'none' });
}

/**
 * Finalize, synthesize, cache — in that order. Never synthesizes text that
 * was not finalized first; with no final text it returns no audio.
 */
export async function runNarrationPipeline(
  options: NarrationPipelineOptions,
): Promise<NarrationPipelineResult> {
  const text = await finalizeNarration(options);
  if (!text.ok) return { audioSource: { stage: 'none' }, attempts: text.attempts };
  const speechTimeoutMs = options.speechTimeoutMs ?? options.providerTimeoutMs;
  const speech = await synthesizeNarration(text.narration, {
    speech: options.speech,
    ...(options.voiceId === undefined ? {} : { voiceId: options.voiceId }),
    ...(options.language === undefined ? {} : { language: options.language }),
    ...(options.cache === undefined ? {} : { cache: options.cache }),
    ...(options.cacheProfile === undefined ? {} : { cacheProfile: options.cacheProfile }),
    ...(speechTimeoutMs === undefined ? {} : { providerTimeoutMs: speechTimeoutMs }),
    ...(options.admit === undefined ? {} : { admit: options.admit }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  return {
    text: text.narration.text,
    textSource: text.narration.source,
    ...(speech.audio === undefined ? {} : { audio: speech.audio }),
    audioSource: speech.source,
    attempts: Object.freeze([...text.attempts, ...speech.attempts]),
  };
}
