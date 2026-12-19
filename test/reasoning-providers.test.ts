import { describe, expect, it } from 'vitest';
import type { ExperienceReasoningEvent } from '../src/experience-providers.js';
import {
  createOllamaReasoningProvider,
  createOpenAICompatibleReasoningProvider,
  type ReasoningFetch,
} from '../src/reasoning-providers.js';

async function collect(events: AsyncIterable<ExperienceReasoningEvent>): Promise<ExperienceReasoningEvent[]> {
  const out: ExperienceReasoningEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

describe('OpenAI-compatible reasoning provider', () => {
  it('posts chat completions with the key in the header only and reports usage', async () => {
    let sent: { url: string; init: RequestInit } | undefined;
    const fetch: ReasoningFetch = async (url, init) => {
      sent = { url, init };
      return new Response(JSON.stringify({
        choices: [{ message: { content: '{"pick":1}' } }],
        usage: { prompt_tokens: 100, completion_tokens: 7, cost: 0.00002 },
      }));
    };
    const provider = createOpenAICompatibleReasoningProvider({
      id: 'openrouter',
      endpoint: 'https://openrouter.ai/api/v1/chat/completions',
      model: 'some/model',
      apiKey: 'secret',
      extraBody: { reasoning: { enabled: false } },
      fetch,
    });
    const events = await collect(provider.generate({
      messages: [{ role: 'system', content: 's' }, { role: 'user', content: 'u' }],
      maxOutputTokens: 120,
      temperature: 0.7,
      response: { kind: 'json' },
    }));
    expect(events).toEqual([
      { type: 'text_delta', delta: '{"pick":1}' },
      { type: 'completed', usage: { inputTokens: 100, outputTokens: 7, costUsd: 0.00002 } },
    ]);
    expect(sent?.url).toBe('https://openrouter.ai/api/v1/chat/completions');
    expect((sent?.init.headers as Record<string, string>).Authorization).toBe('Bearer secret');
    const body = JSON.parse(String(sent?.init.body));
    expect(body).toEqual({
      model: 'some/model',
      messages: [{ role: 'system', content: 's' }, { role: 'user', content: 'u' }],
      max_tokens: 120,
      temperature: 0.7,
      response_format: { type: 'json_object' },
      reasoning: { enabled: false },
    });
    expect(String(sent?.init.body)).not.toContain('secret');
  });

  it('throws on an error status and yields no text for an empty answer', async () => {
    const failing = createOpenAICompatibleReasoningProvider({
      id: 'x', endpoint: 'https://example.test/v1/chat/completions', model: 'm',
      fetch: async () => new Response('{}', { status: 500 }),
    });
    await expect(collect(failing.generate({ messages: [], maxOutputTokens: 1 }))).rejects.toThrow(/500/);
    const empty = createOpenAICompatibleReasoningProvider({
      id: 'x', endpoint: 'https://example.test/v1/chat/completions', model: 'm',
      fetch: async () => new Response(JSON.stringify({ choices: [{ message: { content: null } }] })),
    });
    expect(await collect(empty.generate({ messages: [], maxOutputTokens: 1 }))).toEqual([{ type: 'completed' }]);
  });
});

describe('Ollama reasoning provider', () => {
  it('posts to /api/chat without streaming and maps token counts', async () => {
    let sent: { url: string; body: unknown } | undefined;
    const provider = createOllamaReasoningProvider({
      id: 'qwen',
      model: 'qwen3.5:9b',
      extraBody: { think: false },
      fetch: async (url, init) => {
        sent = { url, body: JSON.parse(String(init.body)) };
        return new Response(JSON.stringify({ message: { content: 'hello' }, prompt_eval_count: 12, eval_count: 3 }));
      },
    });
    expect(provider.descriptor.locality).toBe('local');
    const events = await collect(provider.generate({ messages: [{ role: 'user', content: 'u' }], maxOutputTokens: 150, temperature: 0.8 }));
    expect(events).toEqual([
      { type: 'text_delta', delta: 'hello' },
      { type: 'completed', usage: { inputTokens: 12, outputTokens: 3 } },
    ]);
    expect(sent?.url).toBe('http://127.0.0.1:11434/api/chat');
    expect(sent?.body).toEqual({
      model: 'qwen3.5:9b',
      messages: [{ role: 'user', content: 'u' }],
      stream: false,
      options: { num_predict: 150, temperature: 0.8 },
      think: false,
    });
  });
});
