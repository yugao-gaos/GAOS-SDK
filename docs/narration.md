# Speech providers and narration

Two subpaths turn product text into spoken audio on top of the
[experience provider](/experience-providers) contracts:

- `@yugao-gaos/gaos-sdk/speech-providers` implements
  `ExperienceSpeechSynthesisProvider` for an HTTP cloud text-to-speech service
  and for the browser's `speechSynthesis`.
- `@yugao-gaos/gaos-sdk/narration` runs a fixed pipeline: finalize the text,
  synthesize that exact text, then cache the audio.

The SDK owns the order, deadlines, fallback, and reporting. Prompts, wording,
fallback lines, voices, and provider order stay with the product.

## Speech providers

```ts
import {
  createBrowserSpeechSynthesisProvider,
  createHttpSpeechSynthesisProvider,
} from '@yugao-gaos/gaos-sdk/speech-providers';

const cloud = createHttpSpeechSynthesisProvider({
  id: 'cloud-tts',
  apiKey: serverSideKey,
  voiceId: productVoiceId,
  modelId: 'your-model-id',
  voiceSettings: { stability: 0.5 },
  sampleRate: 24000,
});

const browser = createBrowserSpeechSynthesisProvider({
  id: 'browser-tts',
  language: 'en-US',
  rate: 1,
  pickVoice: (voices) => voices.find((voice) => voice.lang === 'en-US'),
});
```

`createHttpSpeechSynthesisProvider()` posts to
`{baseUrl}/v1/text-to-speech/{voice}/stream?output_format=pcm_<rate>`. The
default `baseUrl` is ElevenLabs' public API; any service with the same shape
works by overriding `baseUrl`, `apiKeyHeader`, `headers`, and `extraBody`. It
yields mono 16-bit PCM frames as the body arrives and throws on an error
status, a JSON answer, or an empty body. `request.voiceId` overrides the
configured voice; `request.language` is sent as `language_code` only when
`sendLanguage` is set, because some models reject it. Inject `fetch` in tests.
Keep the key on a server you control.

`createBrowserSpeechSynthesisProvider()` is a direct-playback provider: it
speaks through `speechSynthesis`, yields no frames, and completes when the
browser reports the end of the utterance. It throws when the API is missing or
the browser reports an error, and aborting calls `speechSynthesis.cancel()`,
which also clears other queued utterances. `health()` reports whether the API
is present; `isBrowserSpeechSynthesisAvailable()` does the same check without a
provider. Pass `environment` to inject a fake in tests or a non-window host.
`playsSpeechDirectly(provider)` tells the two kinds apart.

## Narration pipeline

```ts
import {
  MemoryNarrationAudioCache,
  runNarrationPipeline,
} from '@yugao-gaos/gaos-sdk/narration';
import {
  createOllamaReasoningProvider,
  createOpenAICompatibleReasoningProvider,
} from '@yugao-gaos/gaos-sdk/reasoning-providers';

const result = await runNarrationPipeline({
  reasoning: [hostedModel, localModel],
  request: { messages: productMessages, maxOutputTokens: 200 },
  accept: (text) => !text.includes('#'),
  fallbackLine: () => prewrittenLines[sceneId],
  speech: [cloud, browser],
  voiceId: productVoiceId,
  cache: productCache,
  cacheProfile: 'voice-v1',
  providerTimeoutMs: 25_000,
  speechTimeoutMs: 8_000,
  signal,
});

if (result.audio) play(result.audio);
console.log(result.textSource, result.audioSource, result.attempts);
```

The stages always run in this order:

1. **Finalize.** Each reasoning provider is tried in order. Its deltas are
   joined and trimmed, then checked against `maxLength` (default 1000) and the
   product's `accept`. Partial output from a provider that fails is discarded.
   When no provider serves, the product's `fallbackLine` is used. With no final
   text the pipeline stops and returns no audio.
2. **Cache lookup.** The key is the final text plus `voiceId`, `language`, and
   `cacheProfile`. A hit returns the cached audio without calling a provider.
3. **Synthesize.** Each speech provider is tried in order with exactly the
   final text. A provider that fails, times out, yields no audio, or changes
   format mid-stream is skipped. A direct-playback provider counts as served
   once it finishes speaking and returns no audio.
4. **Cache store.** Audio from a frame-producing provider is stored. Direct
   playback is never cached.

`finalizeNarration()` and `synthesizeNarration()` run the two halves
separately, for example when a room must pin the text in its own state before
anything is spoken. `synthesizeNarration()` refuses any value that did not come
from `finalizeNarration()` or `pinNarrationText()`; use `pinNarrationText()`
for text the product already fixed.

### Deadlines, abort, and admission

`providerTimeoutMs` applies to each reasoning provider, and `speechTimeoutMs`
(defaulting to `providerTimeoutMs`) to each frame-producing speech provider. A
timeout moves on to the next provider, even if the provider ignores its
signal. Direct playback is not timed, because speaking takes as long as the
line. Aborting `signal` stops the whole pipeline and rejects with the signal's
reason; it never falls back.

`admit` wraps every provider call. Return `null` to skip a provider as busy.
It fits `runWithGenerationLease()` from `@yugao-gaos/gaos-sdk/d1-guards`:

```ts
const admit: NarrationAdmission = (stage, providerId, run) => (
  stage === 'speech'
    ? runWithGenerationLease(db, { kind: 'speech', concurrency: 4, leaseSeconds: 90 }, run)
    : run()
);
```

### Cache

`NarrationAudioCache` has `get(key, signal)` and `put(key, audio)`. Cache
errors are recorded as attempts and never fail the pipeline.
`narrationCacheKeyString()` gives a deterministic string to hash or use as an
object-store key. `MemoryNarrationAudioCache` is a bounded in-memory cache for
tests and single processes; it stores and returns copies.

### Report

Every result lists `attempts` in order, each with the stage, the provider id
where there is one, and an outcome: `served`, `failed`, `timeout`, `empty`,
`rejected`, `busy`, or for the cache `hit`, `miss`, `stored`, `failed`.
`textSource` says whether the text came from a reasoning provider (and which),
the fallback line, or pinned text. `audioSource` says whether audio came from
the cache, from a provider (with `playback: 'audio' | 'direct'`), or not at
all. Attempts never contain the narration text.
