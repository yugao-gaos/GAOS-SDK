/** Minimal structural subset of Cloudflare D1. No runtime dependency on Workers types. */
interface Statement {
  bind(...values: (string | number)[]): Statement;
  run(): Promise<unknown>;
}

export interface GenerationDatabase {
  prepare(sql: string): Statement;
  batch(statements: Statement[]): Promise<{ meta: { changes: number } }[]>;
}

/** Apply once via the host's migrations, never during request handling. */
export const generationLeaseSchema: string = `CREATE TABLE generation_leases (
  owner TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  expires INTEGER NOT NULL
);
CREATE INDEX generation_expiry ON generation_leases(expires);`;

/**
 * Atomically admit generation across isolates sharing a D1 database.
 * Returns null at capacity. Use a provider deadline shorter than the lease.
 * The lease limits parallel work, not cumulative usage or provider charges.
 */
export async function runWithGenerationLease<T>(
  db: GenerationDatabase,
  policy: { kind: string; concurrency: number; leaseSeconds: number },
  generate: () => Promise<T>,
): Promise<T | null> {
  const { kind, concurrency, leaseSeconds } = policy;
  if (!kind || !Number.isSafeInteger(concurrency) || concurrency < 1 ||
      !Number.isSafeInteger(leaseSeconds) || leaseSeconds < 1) {
    throw new RangeError('Invalid generation lease policy');
  }
  const owner = crypto.randomUUID();
  const [, claim] = await db.batch([
    db.prepare('DELETE FROM generation_leases WHERE expires<=unixepoch()'),
    db.prepare(`INSERT INTO generation_leases(owner,kind,expires) SELECT ?,?,unixepoch()+?
      WHERE (SELECT count(*) FROM generation_leases WHERE kind=?)<?`)
      .bind(owner, kind, leaseSeconds, kind, concurrency),
  ]);
  if (!claim) throw new Error('Missing generation lease result');
  if (!claim.meta.changes) return null;
  try {
    return await generate();
  } finally {
    await db.prepare('DELETE FROM generation_leases WHERE owner=?').bind(owner).run();
  }
}
