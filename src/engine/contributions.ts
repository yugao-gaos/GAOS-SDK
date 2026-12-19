/**
 * Contribution accounting for cooperative and multi-agent play.
 *
 * A ledger records who supplied an effect, who it reached and how far it got
 * (for example supplied, then used). Products choose their own seat ids,
 * beneficiaries, stages and metric names; the ledger only keeps the records in
 * the order they were credited.
 *
 * {@link shapleyValues} turns "how well did each group of seats do" into each
 * seat's fair share of the result, which is the usual way to measure what one
 * seat or agent adds to a team.
 */

/** Who supplied an effect, and which effect it was. */
export interface ContributionOrigin<TSeat extends string = string> {
  provider: TSeat;
  effect: string;
}

/** One credited amount, from a provider to a beneficiary, at one stage. */
export interface ContributionRecord<
  TSeat extends string = string,
  TBeneficiary extends string = string,
  TStage extends string = string,
> extends ContributionOrigin<TSeat> {
  beneficiary: TBeneficiary;
  stage: TStage;
  metric: string;
  amount: number;
}

/**
 * An append-only list of contribution records, with named open effects whose
 * results can be credited later to the provider that started them.
 */
export class ContributionLedger<
  TSeat extends string = string,
  TBeneficiary extends string = string,
  TStage extends string = string,
> {
  readonly records: ContributionRecord<TSeat, TBeneficiary, TStage>[] = [];
  private readonly active = new Map<string, ContributionOrigin<TSeat>>();

  /** Record an amount. Amounts of zero or less are ignored. */
  credit(
    origin: ContributionOrigin<TSeat>,
    beneficiary: TBeneficiary,
    stage: TStage,
    metric: string,
    amount = 1,
  ): void {
    if (amount > 0) {
      this.records.push({ ...origin, beneficiary, stage, metric, amount });
    }
  }

  /** Remember the origin of an effect that will pay off later under `key`. */
  track(key: string, origin: ContributionOrigin<TSeat>): void {
    this.active.set(key, origin);
  }

  /** The origin tracked under `key`, if any. */
  tracked(key: string): ContributionOrigin<TSeat> | undefined {
    return this.active.get(key);
  }

  /** Credit the origin tracked under `key`. Does nothing when none is tracked. */
  effect(
    key: string,
    beneficiary: TBeneficiary,
    stage: TStage,
    metric: string,
    amount = 1,
  ): void {
    const origin = this.active.get(key);
    if (origin) this.credit(origin, beneficiary, stage, metric, amount);
  }

  /** Stop tracking `key`. */
  clear(key: string): void {
    this.active.delete(key);
  }
}

/** The largest number of players {@link shapleyValues} enumerates exactly. */
export const SHAPLEY_MAX_PLAYERS = 16;

/**
 * Exact Shapley values for a small cooperative game.
 *
 * `value` is called once for every subset of `players` (2^n calls), with the
 * subset in the order the players were given, and must return how well that
 * group did. Each player's result is the weighted average of what adding them
 * changes across all groups without them. The values sum to
 * `value(all) - value(none)`.
 *
 * The result keeps the order of `players`.
 */
export function shapleyValues<TPlayer>(
  players: readonly TPlayer[],
  value: (coalition: readonly TPlayer[]) => number,
): Map<TPlayer, number> {
  const count = players.length;
  if (count > SHAPLEY_MAX_PLAYERS) {
    throw new RangeError(`shapleyValues supports at most ${SHAPLEY_MAX_PLAYERS} players`);
  }
  if (new Set(players).size !== count) {
    throw new RangeError('shapleyValues players must be distinct');
  }
  const limit = 2 ** count;
  const worth: number[] = [];
  for (let mask = 0; mask < limit; mask++) {
    const result = value(players.filter((_, index) => (mask & (1 << index)) !== 0));
    if (!Number.isFinite(result)) {
      throw new RangeError('shapleyValues value must return a finite number');
    }
    worth.push(result);
  }
  const factorial = [1];
  for (let size = 1; size <= count; size++) factorial[size] = size * factorial[size - 1]!;
  const sizeOf = (mask: number): number => {
    let size = 0;
    for (let rest = mask; rest; rest &= rest - 1) size++;
    return size;
  };
  const values = new Map<TPlayer, number>();
  players.forEach((player, index) => {
    const bit = 1 << index;
    let total = 0;
    for (let mask = 0; mask < limit; mask++) {
      if (mask & bit) continue;
      const size = sizeOf(mask);
      const weight = factorial[size]! * factorial[count - size - 1]! / factorial[count]!;
      total += weight * (worth[mask | bit]! - worth[mask]!);
    }
    values.set(player, total);
  });
  return values;
}
