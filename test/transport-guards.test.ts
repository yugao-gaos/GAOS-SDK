import { describe, expect, it } from 'vitest';
import { boundedRequest, checkSocketMessage, rateLimitResponse } from '../src/transport-guards.js';

const url = 'https://game.test/';
const policy = { maxBytes: 4, maxMessages: 2, windowMs: 1000 };

describe('transport guards', () => {
  it('keeps exact signed bytes and refuses oversized streams even without a declared length', async () => {
    const bytes = new Uint8Array([0, 255, 10, 32]);
    const input = () => new Request(url, { method: 'POST', body: bytes, headers: { 'x-proof': 'test' } });
    const result = await boundedRequest(input(), 4);
    expect(result?.headers.get('x-proof')).toBe('test');
    expect(new Uint8Array(await result!.arrayBuffer())).toEqual(bytes);
    expect(await boundedRequest(input(), 3)).toBeNull();
    const declared = input();
    declared.headers.set('content-length', '10');
    expect(await boundedRequest(declared, 4)).toBeNull();
    expect(declared.bodyUsed).toBe(false);
    const empty = new Request(url);
    expect(await boundedRequest(empty, 1)).toBe(empty);
  });

  it('delegates counting to the host and never exposes the rate key', async () => {
    const limiter = { limit: async ({ key }: { key: string }) => ({ success: key === 'ok' }) };
    expect(await rateLimitResponse(limiter, 'ok', 10)).toBeUndefined();
    const busy = await rateLimitResponse(limiter, 'private', 10);
    expect(busy?.status).toBe(429);
    expect(busy?.headers.get('Retry-After')).toBe('10');
    expect(await busy?.text()).not.toContain('private');
  });

  it('counts UTF-8 bytes and preserves the window across host suspension', () => {
    const first = checkSocketMessage('🎲', null, 10, policy);
    expect(first.closeCode).toBeUndefined();
    const second = checkSocketMessage(new ArrayBuffer(4), structuredClone(first.window), 500, policy);
    expect(second.closeCode).toBeUndefined();
    expect(checkSocketMessage('a', second.window, 1009, policy).closeCode).toBe(1008);
    expect(checkSocketMessage('a', second.window, 1010, policy).closeCode).toBeUndefined();
    for (const data of ['🎲a', 'abcde', new ArrayBuffer(5)]) {
      expect(checkSocketMessage(data, null, 0, policy).closeCode).toBe(1009);
    }
  });

  it('rejects invalid budgets', async () => {
    await expect(boundedRequest(new Request(url), NaN)).rejects.toThrow(RangeError);
    expect(() => checkSocketMessage('', null, 0, { ...policy, windowMs: 0 })).toThrow(RangeError);
  });
});
