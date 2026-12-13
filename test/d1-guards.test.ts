import { expect, it, vi } from 'vitest';
import { runWithGenerationLease } from '../src/d1-guards.js';

it('skips generation when busy and releases only its own lease even on failure', async () => {
  const run = vi.fn(async () => {});
  const statement = { bind: vi.fn((..._values: (string | number)[]) => statement), run };
  const db = { prepare: vi.fn(() => statement), batch: vi.fn(async () => [{ meta: { changes: 0 } }, { meta: { changes: 1 } }]) };
  const policy = { kind: 'voice', concurrency: 2, leaseSeconds: 10 };
  const generate = vi.fn(async () => 'audio');
  await expect(runWithGenerationLease(db, { ...policy, concurrency: 0 }, generate)).rejects.toThrow(RangeError);
  db.batch.mockResolvedValueOnce([{ meta: { changes: 0 } }, { meta: { changes: 0 } }]);
  expect(await runWithGenerationLease(db, policy, generate)).toBeNull();
  expect(generate).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();
  expect(await runWithGenerationLease(db, policy, generate)).toBe('audio');
  expect(statement.bind.mock.calls[2]).toEqual([statement.bind.mock.calls[1]?.[0]]);
  await expect(runWithGenerationLease(db, policy, async () => { throw Error('provider offline'); })).rejects.toThrow('provider offline');
  expect(run).toHaveBeenCalledTimes(2);
});
