/**
 * Monthly software subscription rules, as pure functions. All dates are India
 * calendar dates ('YYYY-MM-DD').
 *
 * - A shop is billed on the day of the month it joined (its bill date). A shop
 *   that joined on the 31st is billed on the last day of shorter months.
 * - The first bill date is the first bill date after the join date.
 * - A bill date is due that day. The reminder window is the 7 days before it.
 * - After the bill date there are 5 grace days. After grace, the shop is locked
 *   until that bill is paid.
 * - Price is by active printer count, capped at 4 printers.
 */
import { addDays, addMonths, daysBetween } from './billingSchedule';

export const REMINDER_DAYS = 7;
export const GRACE_DAYS = 5;
export const MAX_PRINTERS_BILLED = 4;

/** Monthly price for each printer count, in rupees. */
export const PRICE_BY_PRINTERS: Readonly<Record<number, number>> = {
  1: 499,
  2: 599,
  3: 699,
  4: 799,
};

export type SubscriptionState = 'active' | 'reminder' | 'due' | 'grace' | 'locked';

export interface SubscriptionStatus {
  state: SubscriptionState;
  /** The bill date the shop owes right now, or the next one when nothing is owed. */
  billDate: string;
  /** Last day of grace for the owed bill; null when nothing is owed yet. */
  graceEndsOn: string | null;
}

/** The printer tier a shop is billed for. Zero printers still pays the first tier. */
export function tierForPrinters(printerCount: number): number {
  return Math.min(Math.max(printerCount, 1), MAX_PRINTERS_BILLED);
}

export function priceForPrinters(printerCount: number): number {
  return PRICE_BY_PRINTERS[tierForPrinters(printerCount)];
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** Bill date in a given month: the join day, clamped to the month's last day. */
function billDateIn(year: number, month: number, day: number): string {
  const d = Math.min(day, daysInMonth(year, month));
  return `${year}-${String(month).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** Every bill date from the first one up to and including `upTo`, oldest first. */
function billDatesUpTo(joinDate: string, upTo: string): string[] {
  const [jy, jm, jd] = joinDate.split('-').map(Number);
  const dates: string[] = [];
  for (let i = 0; ; i++) {
    const anchor = addMonths(`${jy}-${String(jm).padStart(2, '0')}-01`, i);
    const [y, m] = anchor.split('-').map(Number);
    const bill = billDateIn(y, m, jd);
    if (bill > upTo && dates.length > 0) break;
    if (bill > joinDate) dates.push(bill);
    if (i > 12 * 100) throw new Error('bill date search did not terminate');
  }
  return dates;
}

/**
 * The shop's subscription state on `today`.
 * `paidBillDates` are the bill dates already paid.
 */
export function subscriptionStatus(args: {
  today: string;
  joinDate: string;
  paidBillDates: ReadonlySet<string>;
}): SubscriptionStatus {
  const { today, joinDate, paidBillDates } = args;
  const bills = billDatesUpTo(joinDate, addDays(today, 62));
  const upcoming = bills.filter((b) => b > today);
  const past = bills.filter((b) => b <= today);
  const prev = past.length > 0 ? past[past.length - 1] : null;
  const next = upcoming[0];

  if (prev !== null && !paidBillDates.has(prev)) {
    const late = daysBetween(prev, today);
    const graceEndsOn = addDays(prev, GRACE_DAYS);
    const state: SubscriptionState = late === 0 ? 'due' : late <= GRACE_DAYS ? 'grace' : 'locked';
    return { state, billDate: prev, graceEndsOn };
  }

  const untilNext = daysBetween(today, next);
  const state: SubscriptionState = untilNext <= REMINDER_DAYS ? 'reminder' : 'active';
  return { state, billDate: next, graceEndsOn: null };
}
