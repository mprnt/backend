import {
  priceForPrinters,
  subscriptionStatus,
  tierForPrinters,
} from '../../src/services/subscriptionRules';

const NONE = new Set<string>();

describe('subscription bill dates', () => {
  it('first bill is the first bill date after joining', () => {
    // Joined 4 Dec: the 4 Dec itself is not a bill, the first bill is 4 Jan.
    const s = subscriptionStatus({
      today: '2026-12-27',
      joinDate: '2026-12-04',
      paidBillDates: NONE,
    });
    expect(s.state).toBe('active');
    expect(s.billDate).toBe('2027-01-04');
  });

  it('reminder starts 7 days before the bill date', () => {
    const before = subscriptionStatus({
      today: '2026-12-27',
      joinDate: '2026-12-04',
      paidBillDates: NONE,
    });
    const inside = subscriptionStatus({
      today: '2026-12-28',
      joinDate: '2026-12-04',
      paidBillDates: NONE,
    });
    expect(before.state).toBe('active');
    expect(inside.state).toBe('reminder');
  });

  it('a bill on the 31st is billed on the last day of shorter months', () => {
    const s = subscriptionStatus({
      today: '2027-02-22',
      joinDate: '2027-01-31',
      paidBillDates: NONE,
    });
    expect(s.state).toBe('reminder');
    expect(s.billDate).toBe('2027-02-28');
  });
});

describe('subscription grace and lock', () => {
  const join = '2026-12-04';

  it('due on the bill date', () => {
    const s = subscriptionStatus({ today: '2027-01-04', joinDate: join, paidBillDates: NONE });
    expect(s.state).toBe('due');
    expect(s.graceEndsOn).toBe('2027-01-09');
  });

  it('grace for 5 days after the bill date', () => {
    expect(
      subscriptionStatus({ today: '2027-01-05', joinDate: join, paidBillDates: NONE }).state
    ).toBe('grace');
    expect(
      subscriptionStatus({ today: '2027-01-09', joinDate: join, paidBillDates: NONE }).state
    ).toBe('grace');
  });

  it('locked from the sixth day after the bill date', () => {
    expect(
      subscriptionStatus({ today: '2027-01-10', joinDate: join, paidBillDates: NONE }).state
    ).toBe('locked');
  });

  it('paying the bill returns the shop to active with the next bill date', () => {
    const paid = new Set(['2027-01-04']);
    const s = subscriptionStatus({ today: '2027-01-10', joinDate: join, paidBillDates: paid });
    expect(s.state).toBe('active');
    expect(s.billDate).toBe('2027-02-04');
  });
});

describe('printer tiers', () => {
  it('prices by printer count', () => {
    expect(priceForPrinters(1)).toBe(499);
    expect(priceForPrinters(2)).toBe(599);
    expect(priceForPrinters(3)).toBe(699);
    expect(priceForPrinters(4)).toBe(799);
  });

  it('caps at 4 printers and bills at least the first tier', () => {
    expect(tierForPrinters(0)).toBe(1);
    expect(tierForPrinters(5)).toBe(4);
    expect(priceForPrinters(9)).toBe(799);
  });
});
