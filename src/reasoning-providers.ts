import type {
  ExperienceProviderLocality,
  ExperienceReasoningEvent,
  ExperienceReasoningProvider,
  ExperienceReasoningRequest,
  ExperienceReasoningUsage,
} from './experience-providers.js';
import type { JsonObject, JsonValue } from './protocol.js';

/**
 * Concrete reasoning providers for common HTTP model endpoints. Keys stay with
 * the host: pass them only where the code runs on a server you control.
 */

export type ReasoningFetch = (input: string, init: RequestInit) => Promise<Response>;

export interface OpenAICompatibleReasoningOptions {
  id: string;
  label?: string;
  /** Full chat-completions URL, for example https://openrouter.ai/api/v1/chat/completions. */
  endpoint: string;
  model: string;
  apiKey?: string;
  locality?: ExperienceProviderLocality;
  headers?: Readonly<Record<string, string>>;
  /** Extra JSON fields merged into every request body, for example OpenRouter's reasoning switch. */
  extraBody?: JsonObject;
  fetch?: ReasoningFetch;
}

function assertText(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`${label} must not be empty`);
  }
}

function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function usageOf(
  inputTokens: unknown,
  outputTokens: unknown,
  costUsd?: unknown,
): ExperienceReasoningUsage | undefined {
  const input = finite(inputTokens);
  const output = finite(outputTokens);
  const cost = finite(costUsd);
  if (input === undefined && output === undefined && cost === undefined) return undefined;
  return {
    ...(input === undefined ? {} : { inputTokens: input }),
    ...(output === undefined ? {} : { outputTokens: output }),
    ...(cost === undefined ? {} : { costUsd: cost }),
  };
}

function completed(usage: ExperienceReasoningUsage | undefined): ExperienceReasoningEvent {
  return usage === undefined ? { type: 'completed' } : { type: 'completed', usage };
}

function fetcher(custom: ReasoningFetch | undefined): ReasoningFetch {
  if (custom !== undefined) return custom;
  if (typeof globalThis.fetch !== 'function') throw new Error('no fetch implementation is available');
  return (input, init) => globalThis.fetch(input, init);
}

/**
 * OpenAI-compatible chat completions (OpenAI, OpenRouter, and most hosted
 * gateways). Non-streaming: yields the whole answer as one delta.
 */
export function createOpenAICompatibleReasoningProvider(
  options: OpenAICompatibleReasoningOptions,
): ExperienceReasoningProvider {
  assertText(options.id, 'reasoning provider id');
  assertText(options.endpoint, 'reasoning provider endpoint');
  assertText(options.model, 'reasoning provider model');
  const post = fetcher(options.fetch);
  return {
    descriptor: {
      id: options.id,
      kind: 'reasoning',
      locality: options.locality ?? 'cloud',
      ...(options.label === undefined ? {} : { label: options.label }),
    },
    async *generate(request: ExperienceReasoningRequest, signal?: AbortSignal) {
      const body: JsonObject = {
        model: options.model,
        messages: request.messages.map(({ role, content }) => ({ role, content })),
        max_tokens: request.maxOutputTokens,
        ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
        ...(request.response?.kind === 'json' ? { response_format: { type: 'json_object' } } : {}),
        ...(options.extraBody ?? {}),
      };
      const response = await post(options.endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(options.apiKey === undefined ? {} : { Authorization: `Bearer ${options.apiKey}` }),
          ...(options.headers ?? {}),
        },
        body: JSON.stringify(body),
        ...(signal === undefined ? {} : { signal }),
      });
      if (!response.ok) throw new Error(`reasoning provider ${options.id} answered ${response.status}`);
      const data = await response.json() as {
        choices?: { message?: { content?: unknown } }[];
        usage?: { prompt_tokens?: unknown; completion_tokens?: unknown; cost?: unknown };
      };
      const content = data.choices?.[0]?.message?.content;
      const text = typeof content === 'string' ? content : '';
      if (text) yield { type: 'text_delta', delta: text } as const;
      yield completed(usageOf(data.usage?.prompt_tokens, data.usage?.completion_tokens, data.usage?.cost));
    },
  };
}

export interface OllamaReasoningOptions {
  id: string;
  label?: string;
  model: string;
  /** Ollama base URL. Defaults to http://127.0.0.1:11434. */
  baseUrl?: string;
  /** Extra Ollama options, for example { think: false }. Merged into the request body. */
  extraBody?: JsonObject;
  fetch?: ReasoningFetch;
}

/** A local Ollama model through /api/chat. Non-streaming. */
export function createOllamaReasoningProvider(
  options: OllamaReasoningOptions,
): ExperienceReasoningProvider {
  assertText(options.id, 'reasoning provider id');
  assertText(options.model, 'reasoning provider model');
  const base = (options.baseUrl ?? 'http://127.0.0.1:11434').replace(/\/+$/, '');
  const post = fetcher(options.fetch);
  return {
    descriptor: {
      id: options.id,
      kind: 'reasoning',
      locality: 'local',
      ...(options.label === undefined ? {} : { label: options.label }),
    },
    async *generate(request: ExperienceReasoningRequest, signal?: AbortSignal) {
      const modelOptions: JsonObject = { num_predict: request.maxOutputTokens };
      if (request.temperature !== undefined) modelOptions.temperature = request.temperature;
      const body: JsonObject = {
        model: options.model,
        messages: request.messages.map(({ role, content }) => ({ role, content })),
        stream: false,
        options: modelOptions,
        ...(request.response?.kind === 'json' ? { format: (request.response.schema ?? 'json') as JsonValue } : {}),
        ...(options.extraBody ?? {}),
      };
      const response = await post(`${base}/api/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        ...(signal === undefined ? {} : { signal }),
      });
      if (!response.ok) throw new Error(`reasoning provider ${options.id} answered ${response.status}`);
      const data = await response.json() as {
        message?: { content?: unknown };
        prompt_eval_count?: unknown;
        eval_count?: unknown;
      };
      const text = typeof data.message?.content === 'string' ? data.message.content : '';
      if (text) yield { type: 'text_delta', delta: text } as const;
      yield completed(usageOf(data.prompt_eval_count, data.eval_count));
    },
  };
}
