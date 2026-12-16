/**
 * Things still open when a shop, partner or printer is erased: refunds not yet
 * settled, payments not completed, prints in the queue, charges still due. They
 * never stop an erase. The super admin sees them first and then decides whether
 * to resolve them or delete anyway, so the erase carries on with them included.
 */

export interface PendingItem {
  key: string;
  label: string;
  count: number;
}

export const PENDING_LABELS: Readonly<Record<string, string>> = {
  pending_refunds: 'Refunds not yet settled at the gateway',
  pending_payments: 'Payments not yet completed',
  open_prints: 'Print jobs still queued or printing',
  unpaid_billing: 'Hardware or software charges still due',
  unpaid_subscription: 'Subscription payments still pending',
  printers_online: 'Printers online right now',
};

/** The items with a count above zero, in the order of PENDING_LABELS. */
export function pendingItems(counts: Record<string, number>): PendingItem[] {
  return Object.keys(PENDING_LABELS)
    .filter((key) => (counts[key] ?? 0) > 0)
    .map((key) => ({ key, label: PENDING_LABELS[key], count: counts[key] }));
}
