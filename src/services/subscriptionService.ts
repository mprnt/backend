import { Database, db } from '../config/database';
import env from '../config/environment';
import { AppError } from '../utils/errors';
import logger from '../utils/logger';
import { istDate } from './billingSchedule';
import { RazorpayService } from './razorpayService';
import { priceForPrinters, subscriptionStatus, SubscriptionStatus } from './subscriptionRules';

/** Razorpay order note that routes a captured payment to this flow, not print jobs. */
export const SUBSCRIPTION_PRODUCT = 'mprnt-subscription';

/** Chance a dashboard visit shows the reminder popup while the target is not yet reached. */
const POPUP_CHANCE = 0.35;

export interface SubscriptionView {
  state: SubscriptionStatus['state'];
  billDate: string;
  graceEndsOn: string | null;
  printerCount: number;
  amount: number;
  lastPaidBillDate: string | null;
}

export interface DashboardSubscription extends SubscriptionView {
  /** True when this visit should show the reminder popup. Only in the reminder window. */
  showPopup: boolean;
  keyId: string;
}

export interface PaymentStart {
  orderId: string;
  amount: number;
  currency: string;
  keyId: string;
  billDate: string;
}

interface OrgRow {
  created_at: Date;
}

interface PaidRow {
  bill_date: string;
}

interface PendingRow {
  bill_date: string;
  amount: string;
  razorpay_order_id: string | null;
}

type Gateway = Pick<RazorpayService, 'createSubscriptionOrder'>;

/**
 * Monthly software subscription: what a shop owes, its printer count, popups
 * and payments. The lock itself is decided in the request gate; this service
 * only answers questions and records payments.
 */
export class SubscriptionService {
  private gateway?: Gateway;

  constructor(
    private database: Database = db,
    gateway?: Gateway
  ) {
    this.gateway = gateway;
  }

  private getGateway(): Gateway {
    if (!this.gateway) {
      this.gateway = new RazorpayService();
    }
    return this.gateway;
  }

  private async printerCount(organizationId: string): Promise<number> {
    const r = await this.database.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM printers p JOIN kiosks k ON k.id = p.kiosk_id
        WHERE k.organization_id = $1 AND p.revoked_at IS NULL`,
      [organizationId]
    );
    return r.rows[0]?.n ?? 0;
  }

  private async paidBillDates(organizationId: string): Promise<Set<string>> {
    const r = await this.database.query<PaidRow>(
      `SELECT to_char(bill_date, 'YYYY-MM-DD') AS bill_date FROM subscription_payments
        WHERE organization_id = $1 AND status = 'paid'`,
      [organizationId]
    );
    return new Set(r.rows.map((x) => x.bill_date));
  }

  /** The shop's join date in India time, or null when there is no such shop. */
  private async joinDate(organizationId: string): Promise<string | null> {
    const r = await this.database.query<OrgRow>(
      `SELECT created_at FROM organizations WHERE id = $1 AND deleted_at IS NULL`,
      [organizationId]
    );
    return r.rows[0] ? istDate(r.rows[0].created_at) : null;
  }

  /**
   * Read-only: the subscription state, with no writes. Null when the shop does not
   * exist. Used by the request gate and by super admin.
   */
  async read(organizationId: string, now: Date = new Date()): Promise<SubscriptionView | null> {
    const [joinDate, paid, printers] = await Promise.all([
      this.joinDate(organizationId),
      this.paidBillDates(organizationId),
      this.printerCount(organizationId),
    ]);
    if (joinDate === null) return null;
    const status = subscriptionStatus({ today: istDate(now), joinDate, paidBillDates: paid });
    return {
      state: status.state,
      billDate: status.billDate,
      graceEndsOn: status.graceEndsOn,
      printerCount: printers,
      amount: priceForPrinters(printers),
      lastPaidBillDate: [...paid].sort().pop() ?? null,
    };
  }

  /** True when the shop must be stopped: the bill is past its grace period and unpaid. */
  async isLocked(organizationId: string, now: Date = new Date()): Promise<boolean> {
    const view = await this.read(organizationId, now);
    return view?.state === 'locked';
  }

  /** Locked by kiosk code, for the QR site and printer polling. Unknown kiosks are not locked. */
  async isKioskLocked(kioskUuid: string, now: Date = new Date()): Promise<boolean> {
    const r = await this.database.query<{ organization_id: string | null }>(
      `SELECT organization_id FROM kiosks WHERE id = $1`,
      [kioskUuid]
    );
    const orgId = r.rows[0]?.organization_id;
    if (!orgId) return false;
    return this.isLocked(orgId, now);
  }

  /**
   * The dashboard's view for one visit. Records the bill amount once the bill
   * date is reached, and picks whether to show a reminder popup.
   */
  async dashboard(organizationId: string, now: Date = new Date()): Promise<DashboardSubscription> {
    const view = await this.read(organizationId, now);
    if (!view) throw new AppError('Shop not found', 404);
    const keyId = env.payment.razorpay_key_id;

    if (
      view.state === 'due' ||
      view.state === 'grace' ||
      view.state === 'locked' ||
      view.state === 'reminder'
    ) {
      await this.ensurePending(organizationId, view.billDate, view.printerCount);
    }

    let showPopup = false;
    if (view.state === 'reminder') {
      showPopup = await this.rollPopup(organizationId, view.billDate);
    }

    return { ...view, showPopup, keyId };
  }

  /** Pending payment for one bill date. The amount is fixed the first time it is written. */
  private async ensurePending(
    organizationId: string,
    billDate: string,
    printerCount: number
  ): Promise<void> {
    await this.database.query(
      `INSERT INTO subscription_payments (organization_id, bill_date, printer_count, amount, status)
       VALUES ($1, $2, $3, $4, 'pending')
       ON CONFLICT (organization_id, bill_date) DO NOTHING`,
      [organizationId, billDate, printerCount, priceForPrinters(printerCount)]
    );
  }

  /**
   * Shows the reminder popup on some visits until the shop has seen 2 or 3 of
   * them for this bill date. The target is picked once per bill date.
   */
  private async rollPopup(organizationId: string, billDate: string): Promise<boolean> {
    const target = Math.random() < 0.5 ? 2 : 3;
    await this.database.query(
      `INSERT INTO subscription_reminders (organization_id, bill_date, popup_target)
       VALUES ($1, $2, $3) ON CONFLICT (organization_id, bill_date) DO NOTHING`,
      [organizationId, billDate, target]
    );
    const row = await this.database.query<{ popups_shown: number; popup_target: number }>(
      `SELECT popups_shown, popup_target FROM subscription_reminders
        WHERE organization_id = $1 AND bill_date = $2`,
      [organizationId, billDate]
    );
    const r = row.rows[0];
    if (!r || r.popups_shown >= r.popup_target || Math.random() >= POPUP_CHANCE) {
      return false;
    }
    const bumped = await this.database.query(
      `UPDATE subscription_reminders SET popups_shown = popups_shown + 1
        WHERE organization_id = $1 AND bill_date = $2 AND popups_shown < popup_target`,
      [organizationId, billDate]
    );
    return (bumped.rowCount ?? 0) > 0;
  }

  /**
   * Starts a Razorpay payment for the bill the shop owes now (or the upcoming one
   * inside the reminder window). Returns what the Checkout screen needs.
   */
  async startPayment(organizationId: string, now: Date = new Date()): Promise<PaymentStart> {
    const view = await this.read(organizationId, now);
    if (!view) throw new AppError('Shop not found', 404);
    if (view.state === 'active') {
      throw new AppError('Nothing is due right now', 409, 'NOTHING_DUE');
    }

    await this.ensurePending(organizationId, view.billDate, view.printerCount);
    const pending = await this.database.query<PendingRow>(
      `SELECT to_char(bill_date, 'YYYY-MM-DD') AS bill_date, amount, razorpay_order_id
         FROM subscription_payments
        WHERE organization_id = $1 AND bill_date = $2 AND status = 'pending'`,
      [organizationId, view.billDate]
    );
    const row = pending.rows[0];
    if (!row) {
      throw new AppError('This bill is already paid', 409, 'ALREADY_PAID');
    }
    const amount = parseFloat(row.amount);

    if (row.razorpay_order_id) {
      return {
        orderId: row.razorpay_order_id,
        amount,
        currency: 'INR',
        keyId: env.payment.razorpay_key_id,
        billDate: view.billDate,
      };
    }

    const order = await this.getGateway().createSubscriptionOrder({
      amount,
      notes: {
        product: SUBSCRIPTION_PRODUCT,
        organization_id: organizationId,
        bill_date: view.billDate,
      },
    });
    await this.database.query(
      `UPDATE subscription_payments SET razorpay_order_id = $1
        WHERE organization_id = $2 AND bill_date = $3 AND status = 'pending' AND razorpay_order_id IS NULL`,
      [order.orderId, organizationId, view.billDate]
    );
    return {
      orderId: order.orderId,
      amount,
      currency: 'INR',
      keyId: env.payment.razorpay_key_id,
      billDate: view.billDate,
    };
  }

  /**
   * Called from the Razorpay webhook for a captured subscription payment.
   * Idempotent: a repeated event marks nothing new. The amount must match the bill.
   */
  async markPaid(args: {
    orderId: string;
    paymentId: string;
    amountRupees: number;
  }): Promise<{ updated: boolean; reason?: string }> {
    const row = await this.database.query<{ amount: string; status: string }>(
      `SELECT amount, status FROM subscription_payments WHERE razorpay_order_id = $1`,
      [args.orderId]
    );
    const bill = row.rows[0];
    if (!bill) {
      return { updated: false, reason: 'unknown_order' };
    }
    if (bill.status === 'paid') {
      return { updated: false, reason: 'already_paid' };
    }
    if (parseFloat(bill.amount) !== args.amountRupees) {
      logger.error('Subscription payment amount mismatch', {
        orderId: args.orderId,
        expected: bill.amount,
        got: args.amountRupees,
      });
      return { updated: false, reason: 'amount_mismatch' };
    }

    const result = await this.database.query(
      `UPDATE subscription_payments
          SET status = 'paid', razorpay_payment_id = $2, paid_at = NOW()
        WHERE razorpay_order_id = $1 AND status = 'pending'`,
      [args.orderId, args.paymentId]
    );
    return { updated: (result.rowCount ?? 0) > 0 };
  }
}

export const subscriptionService = new SubscriptionService();
