/** Host-side limits. Keep these outside deterministic game state and replay. */
export interface SocketPolicy {
  maxBytes: number;
  maxMessages: number;
  windowMs: number;
}

export interface SocketWindow {
  until: number;
  count: number;
}

function positive(value: number): void {
  if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError('Expected a positive integer limit');
}

/** Store the returned window per connection, including across hibernation. Call before parsing. */
export function checkSocketMessage(
  data: string | ArrayBuffer,
  previous: SocketWindow | null,
  now: number,
  policy: SocketPolicy,
): { window: SocketWindow; closeCode?: 1008 | 1009 } {
  positive(policy.maxBytes);
  positive(policy.maxMessages);
  positive(policy.windowMs);
  const window = previous && previous.until > now
    ? { until: previous.until, count: previous.count + 1 }
    : { until: now + policy.windowMs, count: 1 };
  if (window.count > policy.maxMessages) return { window, closeCode: 1008 };
  // Reject long strings before allocating a second copy for the UTF-8 length.
  const tooLarge = typeof data === 'string'
    ? data.length > policy.maxBytes || new TextEncoder().encode(data).byteLength > policy.maxBytes
    : data.byteLength > policy.maxBytes;
  return tooLarge ? { window, closeCode: 1009 } : { window };
}

/** Consume a Fetch request once. Return null on overflow, preserving raw bytes on success. */
export async function boundedRequest(request: Request, maxBytes: number): Promise<Request | null> {
  positive(maxBytes);
  if (Number(request.headers.get('Content-Length')) > maxBytes) return null;
  if (!request.body) return request;
  const reader = request.body.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        void reader.cancel().catch(() => {});
        return null;
      }
      if (value.byteLength) chunks.push(value.slice());
    }
  } finally {
    reader.releaseLock();
  }
  return new Request(request, { body: new Blob(chunks) });
}

/** Use the deployment's own limiter. The key must come from trusted host metadata. */
export async function rateLimitResponse(
  limiter: { limit(input: { key: string }): Promise<{ success: boolean }> },
  key: string,
  retrySeconds: number,
): Promise<Response | undefined> {
  positive(retrySeconds);
  if ((await limiter.limit({ key })).success) return;
  return Response.json({ error: 'Too many requests. Try again shortly.' }, {
    status: 429,
    headers: { 'Retry-After': String(retrySeconds), 'Cache-Control': 'no-store' },
  });
}
