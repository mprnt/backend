import { AppError } from '../utils/errors';

/**
 * One band of a price set: from `minUnits` units onward, every unit of the job costs
 * `pricePerUnit`. A unit is a printed page for single-sided work, a physical sheet for
 * double-sided work, counted across every copy.
 */
export interface PriceTier {
  minUnits: number;
  pricePerUnit: number;
}

/** Most bands one price set may have. Generous, but keeps a typo from making a huge list. */
export const MAX_TIERS_PER_SET = 20;
/** Largest band start. A job is at most a few thousand units in practice. */
export const MAX_TIER_UNITS = 100000;
/** Sanity ceiling per unit, matching the rest of the pricing code. */
export const MAX_PRICE_PER_UNIT = 1000;

export function sortTiers(tiers: readonly PriceTier[]): PriceTier[] {
  return [...tiers].sort((a, b) => a.minUnits - b.minUnits);
}

/**
 * The price per unit for a job of `units`, under the cliff rule: the highest band the
 * job reaches sets the price for every unit of the job. The set must not be empty.
 */
export function tierPriceFor(tiers: readonly PriceTier[], units: number): number {
  const sorted = sortTiers(tiers);
  if (sorted.length === 0) {
    throw new Error('A price set needs at least one band');
  }
  let price = sorted[0].pricePerUnit;
  for (const tier of sorted) {
    if (tier.minUnits <= units) price = tier.pricePerUnit;
  }
  return price;
}

/**
 * Refuses a band set that cannot price a job: it must start at 1 so every job has a
 * price, bands must be distinct, and each price must be a sane non-negative number.
 * Prices may rise or fall between bands; the shop decides that.
 */
export function validateTierSet(tiers: readonly PriceTier[], label = 'Price'): void {
  if (tiers.length === 0) {
    throw new AppError(`${label}: add at least one price`, 400, 'INVALID_PRICE');
  }
  if (tiers.length > MAX_TIERS_PER_SET) {
    throw new AppError(`${label}: at most ${MAX_TIERS_PER_SET} bands`, 400, 'INVALID_PRICE');
  }
  const sorted = sortTiers(tiers);
  if (sorted[0].minUnits !== 1) {
    throw new AppError(`${label}: the first band starts at 1`, 400, 'INVALID_PRICE');
  }
  for (let i = 0; i < sorted.length; i++) {
    const tier = sorted[i];
    if (!Number.isInteger(tier.minUnits) || tier.minUnits < 1 || tier.minUnits > MAX_TIER_UNITS) {
      throw new AppError(
        `${label}: band starts must be whole numbers from 1 to ${MAX_TIER_UNITS}`,
        400,
        'INVALID_PRICE'
      );
    }
    if (i > 0 && sorted[i - 1].minUnits === tier.minUnits) {
      throw new AppError(`${label}: two bands start at ${tier.minUnits}`, 400, 'INVALID_PRICE');
    }
    if (!Number.isFinite(tier.pricePerUnit) || tier.pricePerUnit < 0) {
      throw new AppError(`${label}: a price must be zero or more`, 400, 'INVALID_PRICE');
    }
    if (tier.pricePerUnit > MAX_PRICE_PER_UNIT) {
      throw new AppError(
        `${label}: a price cannot exceed ${MAX_PRICE_PER_UNIT}`,
        400,
        'INVALID_PRICE'
      );
    }
  }
}

/** A stored band with the time its set took effect and the group it belongs to. */
export interface DatedTier {
  groupKey: string;
  effectiveFrom: Date | string;
}

const millis = (value: Date | string): number => new Date(value).getTime();

/**
 * The rows in force: for each group, only the rows of its latest set. A set is every row
 * a single save wrote for that group, which all share one effective_from.
 */
export function latestTierSets<T extends DatedTier>(rows: readonly T[]): T[] {
  const latest = new Map<string, number>();
  for (const row of rows) {
    const time = millis(row.effectiveFrom);
    const current = latest.get(row.groupKey);
    if (current === undefined || time > current) latest.set(row.groupKey, time);
  }
  return rows.filter((row) => millis(row.effectiveFrom) === latest.get(row.groupKey));
}

export interface ScopedTierRow extends DatedTier {
  scope: 'kiosk' | 'organization' | 'platform';
  minUnits: number;
  pricePerUnit: number;
}

/**
 * The band set a job is priced with: the most specific scope that has one (kiosk, then
 * shop, then platform). Returns an empty list when no scope has a price.
 */
export function pickScopeTiers(rows: readonly ScopedTierRow[]): PriceTier[] {
  for (const scope of ['kiosk', 'organization', 'platform'] as const) {
    const inScope = rows.filter((r) => r.scope === scope);
    if (inScope.length === 0) continue;
    const set = latestTierSets(inScope.map((r) => ({ ...r, groupKey: scope })));
    return sortTiers(set.map((r) => ({ minUnits: r.minUnits, pricePerUnit: r.pricePerUnit })));
  }
  return [];
}
