import crypto from 'crypto';
import https from 'https';
import env from '../config/environment';
import logger from '../utils/logger';
import { AppError } from '../utils/errors';
import { hmacSha256Hex, safeEqual } from '../utils/crypto';
import {
  IPaymentService,
  PaymentOrder,
  PaymentTransaction,
  CreatePaymentOrderParams,
  VerifyPaymentParams,
  PaymentMethod,
  PaymentStatus,
  RefundResult,
} from '../types/payment';

/** Razorpay order ids (`order_…`) and payment ids (`pay_…`), including the local mock forms. */
const RAZORPAY_ORDER_ID_RE = /^order_[A-Za-z0-9_]{6,64}$/;
const RAZORPAY_PAYMENT_ID_RE = /^pay_[A-Za-z0-9_]{6,64}$/;

// Extends IPaymentService with simulation methods for local development/testing
export interface IRazorpayService extends IPaymentService {
  simulatePaymentSuccess(orderId: string): Promise<{ paymentId: string; signature: string }>;
  simulatePaymentFailure(orderId: string, errorCode?: string): Promise<void>;
}

interface RazorpayOrderResponse {
  id: string;
  entity: string;
  amount: number;
  currency: string;
  status: string;
  created_at: number;
}

interface RazorpayPayment {
  id: string;
  entity: string;
  amount: number;
  currency: string;
  status: string;
  method: string;
  order_id?: string;
  created_at: number;
}

interface RazorpayRefund {
  id: string;
  entity: string;
  amount: number;
  currency: string;
  status: string;
  created_at: number;
}

/**
 * RazorpayService — production payment gateway integration.
 * Uses the real Razorpay REST API (no SDK dependency needed).
 *
 * Switch to live mode by setting RAZORPAY_KEY_ID to a key prefixed
 * with "rzp_live_" in your environment. Test mode keys start with "rzp_test_".
 */
/** Razorpay's error body, kept whole so a refusal says what was wrong. */
export interface GatewayErrorDetail {
  status: number;
  description: string;
  code?: string;
  field?: string;
  reason?: string;
  source?: string;
  step?: string;
}

/** Reads the `error` object Razorpay returns on a non-2xx response. Pure, so it can be tested. */
export function gatewayErrorDetail(status: number, body: unknown): GatewayErrorDetail {
  const error =
    typeof body === 'object' && body !== null && 'error' in body ? body.error : undefined;
  const fields: Record<string, unknown> =
    typeof error === 'object' && error !== null ? (error as Record<string, unknown>) : {};
  const text = (key: string): string | undefined => {
    const value = fields[key];
    return typeof value === 'string' && value ? value : undefined;
  };

  return {
    status,
    description: text('description') ?? 'Razorpay API error',
    code: text('code'),
    field: text('field'),
    reason: text('reason'),
    source: text('source'),
    step: text('step'),
  };
}

export class RazorpayService implements IRazorpayService {
  private apiKey: string;
  private apiSecret: string;
  // In-memory store for simulating payments during local development/testing
  private mockOrders: Map<string, PaymentOrder> = new Map();

  /**
   * With no arguments this uses MPrnt's keys from the environment. A shop that takes its
   * own payments passes its own key id and secret.
   */
  constructor(credentials?: { keyId: string; keySecret: string }) {
    this.apiKey = credentials?.keyId ?? env.payment.razorpay_key_id;
    this.apiSecret = credentials?.keySecret ?? env.payment.razorpay_key_secret;

    if (!this.apiKey || !this.apiSecret) {
      throw new AppError('Razorpay API credentials not configured', 500);
    }
  }

  /**
   * Asks Razorpay whether this key pair is accepted, before it is saved anywhere. A pair
   * Razorpay rejects (401) is refused with a clear message; any other failure means the
   * check could not be made, so the save is refused too rather than storing an unknown pair.
   */
  async verifyCredentials(): Promise<void> {
    try {
      await this.request('GET', '/payments?count=1');
    } catch (error) {
      const status = (error as { statusCode?: number }).statusCode;
      if (status === 401) {
        throw new AppError(
          'Razorpay did not accept this Key ID and Key Secret. Check that both come from the same key pair in the Razorpay dashboard.',
          400,
          'RAZORPAY_KEYS_REJECTED'
        );
      }
      logger.error('Could not verify Razorpay keys', { status, error: String(error) });
      throw new AppError(
        'Could not reach Razorpay to check these keys. Please try again in a moment.',
        503,
        'RAZORPAY_UNREACHABLE'
      );
    }
  }

  private request(method: string, endpoint: string, body?: unknown): Promise<unknown> {
    const auth = Buffer.from(`${this.apiKey}:${this.apiSecret}`).toString('base64');

    const options: https.RequestOptions = {
      hostname: 'api.razorpay.com',
      path: `/v1${endpoint}`,
      method,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Basic ${auth}`,
      },
    };

    return new Promise((resolve, reject) => {
      const req = https.request(options, (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => {
          try {
            const parsed = JSON.parse(data) as Record<string, unknown>;
            if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
              resolve(parsed);
            } else {
              const gateway = gatewayErrorDetail(res.statusCode || 500, parsed);
              const err = new Error(gateway.description) as Error & {
                statusCode?: number;
                gateway?: GatewayErrorDetail;
              };
              err.statusCode = gateway.status;
              err.gateway = gateway;
              reject(err);
            }
          } catch (err) {
            reject(err instanceof Error ? err : new Error(String(err)));
          }
        });
      });

      req.on('error', reject);

      if (body) {
        req.write(JSON.stringify(body));
      }

      req.end();
    });
  }

  private isTestKey(): boolean {
    return !this.apiKey.startsWith('rzp_');
  }

  /**
   * Create a payment order via Razorpay
   */
  async createOrder(params: CreatePaymentOrderParams): Promise<PaymentOrder> {
    if (this.isTestKey()) {
      return this.createMockOrder(params);
    }

    const body = {
      amount: Math.round(params.amount * 100), // Razorpay accepts amount in paise
      currency: params.currency || 'INR',
      // Tags let reports and reconciliation separate this flow from any other
      // flow on the same Razorpay account.
      // Razorpay caps receipts at 56 characters, so the job ID goes in without dashes.
      receipt: `mp_${params.jobId.replace(/-/g, '')}_${Date.now()}`,
      notes: { product: 'mprnt-print', job_id: params.jobId },
      payment_capture: true, // Auto-capture
    };

    const response = (await this.request('POST', '/orders', body)) as RazorpayOrderResponse;

    const order: PaymentOrder = {
      id: crypto.randomUUID(),
      orderId: response.id,
      amount: response.amount / 100, // Convert back to rupees
      currency: response.currency,
      status: 'created',
      createdAt: new Date(response.created_at * 1000),
    };

    // Store in memory for simulation endpoints (local dev only)
    this.storeOrder(order);

    logger.info('Razorpay order created', { orderId: response.id, amount: response.amount });

    return order;
  }

  /**
   * A Razorpay order for a monthly software subscription bill. The notes tell the
   * webhook this is a subscription, not a print job.
   */
  async createSubscriptionOrder(params: {
    amount: number;
    notes: Record<string, string>;
  }): Promise<PaymentOrder> {
    if (this.isTestKey()) {
      return this.createMockOrder({ jobId: params.notes.organization_id, amount: params.amount });
    }

    const body = {
      amount: Math.round(params.amount * 100),
      currency: 'INR',
      receipt: `mp_sub_${params.notes.organization_id.replace(/-/g, '').slice(0, 20)}_${params.notes.bill_date.replace(/-/g, '')}`,
      notes: params.notes,
      payment_capture: true,
    };

    const response = (await this.request('POST', '/orders', body)) as RazorpayOrderResponse;

    const order: PaymentOrder = {
      id: crypto.randomUUID(),
      orderId: response.id,
      amount: response.amount / 100,
      currency: response.currency,
      status: 'created',
      createdAt: new Date(response.created_at * 1000),
    };
    this.storeOrder(order);
    logger.info('Subscription order created', { orderId: response.id, amount: response.amount });
    return order;
  }

  /**
   * Create a mock payment order for local development/testing.
   * Used when RAZORPAY_KEY_ID is a placeholder or test key.
   */
  private createMockOrder(params: CreatePaymentOrderParams): PaymentOrder {
    const orderId = `order_mock_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;
    const order: PaymentOrder = {
      id: crypto.randomUUID(),
      orderId,
      amount: params.amount,
      currency: params.currency || 'INR',
      status: 'created',
      createdAt: new Date(),
    };

    this.storeOrder(order);

    logger.info('Mock payment order created', { orderId, amount: params.amount });

    return order;
  }

  /**
   * Verify payment signature against Razorpay's HMAC
   */
  async verifyPayment(params: VerifyPaymentParams): Promise<boolean> {
    const { orderId, paymentId, signature } = params;

    // These values are client input and are placed into an outbound API path
    // below. Reject anything that is not a Razorpay-shaped identifier before any
    // request is made (BE-07).
    if (!RAZORPAY_ORDER_ID_RE.test(orderId) || !RAZORPAY_PAYMENT_ID_RE.test(paymentId)) {
      throw new AppError('Invalid payment or order identifier', 400, 'INVALID_PAYMENT_ID');
    }

    if (this.isTestKey()) {
      const order = this.getMockOrder(orderId);
      if (!order) {
        throw new AppError('Payment order not found', 404);
      }

      const generatedSignature = hmacSha256Hex(this.apiSecret, `${orderId}|${paymentId}`);

      if (!safeEqual(generatedSignature, signature)) {
        throw new AppError('Invalid payment signature', 400);
      }

      logger.info('Mock payment verified', { orderId, paymentId });
      return true;
    }

    // Fetch payment details to get the actual amount for signature verification
    const payment = (await this.request(
      'GET',
      `/payments/${encodeURIComponent(paymentId)}`
    )) as RazorpayPayment;

    if (payment.order_id !== orderId) {
      throw new AppError('Payment does not belong to this order', 400);
    }

    // Razorpay signature verification
    const generatedSignature = hmacSha256Hex(this.apiSecret, `${orderId}|${paymentId}`);

    const isSignatureValid = safeEqual(generatedSignature, signature);

    if (!isSignatureValid) {
      throw new AppError('Invalid payment signature', 400);
    }

    // Verify the payment is actually captured
    if (payment.status !== 'captured') {
      throw new AppError(`Payment not captured, status: ${payment.status}`, 400);
    }

    logger.info('Razorpay payment verified', { orderId, paymentId });
    return true;
  }

  /**
   * Capture a payment (for manual capture mode)
   */
  async capturePayment(paymentId: string, amount: number): Promise<PaymentTransaction> {
    const body = {
      amount: Math.round(amount * 100),
    };

    const response = (await this.request(
      'POST',
      `/payments/${paymentId}/capture`,
      body
    )) as RazorpayPayment;

    if (!response.order_id) {
      throw new AppError('Payment does not have an associated order', 400);
    }

    const order = await this.getOrderStatus(response.order_id);

    return {
      id: crypto.randomUUID(),
      orderId: order.orderId,
      paymentId,
      amount: response.amount / 100,
      currency: response.currency,
      method: this.mapPaymentMethod(response.method),
      status: this.mapPaymentStatus(response.status),
      createdAt: new Date(response.created_at * 1000),
      updatedAt: new Date(),
    };
  }

  /**
   * Get order status from Razorpay
   */
  async getOrderStatus(orderId: string): Promise<PaymentOrder> {
    const response = (await this.request('GET', `/orders/${orderId}`)) as RazorpayOrderResponse;

    return {
      id: crypto.randomUUID(),
      orderId: response.id,
      amount: response.amount / 100,
      currency: response.currency,
      status:
        response.status === 'created'
          ? 'created'
          : response.status === 'attempted'
            ? 'pending'
            : 'captured',
      createdAt: new Date(response.created_at * 1000),
    };
  }

  /**
   * Refund a captured payment (full refund when amount is omitted).
   * With a placeholder key (mock mode) no request leaves the process.
   */
  async refundPayment(
    paymentId: string,
    amount?: number,
    notes?: Record<string, string>
  ): Promise<RefundResult> {
    if (this.isTestKey()) {
      const refundId = `rfnd_mock_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;
      logger.info('Mock refund issued', { paymentId, refundId, amount });
      return { refundId, paymentId, amount: amount ?? 0, currency: 'INR', status: 'processed' };
    }

    const body: { amount?: number; notes?: Record<string, string> } = {};
    if (amount) {
      body.amount = Math.round(amount * 100);
    }
    if (notes) {
      body.notes = notes;
    }

    const response = (await this.request(
      'POST',
      `/payments/${paymentId}/refund`,
      body
    )) as RazorpayRefund;

    return {
      refundId: response.id,
      paymentId,
      amount: response.amount / 100,
      currency: response.currency,
      status: response.status,
    };
  }

  private mapPaymentMethod(method: string): PaymentMethod {
    switch (method) {
      case 'upi':
        return 'upi';
      case 'netbanking':
        return 'netbanking';
      case 'wallet':
        return 'wallet';
      case 'card':
      case 'card_network':
        return 'card';
      default:
        return 'card';
    }
  }

  private mapPaymentStatus(status: string): PaymentStatus {
    switch (status) {
      case 'captured':
        return 'captured';
      case 'refunded':
        return 'refunded';
      case 'failed':
        return 'failed';
      default:
        return 'pending';
    }
  }

  /**
   * For local development: store orders in memory so simulation endpoints work
   * without making real API calls. In production, orders are fetched from Razorpay.
   */
  private storeOrder(order: PaymentOrder): void {
    this.mockOrders.set(order.orderId, order);
  }

  private getMockOrder(orderId: string): PaymentOrder | undefined {
    return this.mockOrders.get(orderId);
  }

  /**
   * Simulate a successful payment (local dev/testing only).
   * Returns a paymentId and signature that frontend can use to verify.
   */
  async simulatePaymentSuccess(orderId: string): Promise<{ paymentId: string; signature: string }> {
    const order = this.getMockOrder(orderId);

    if (!order) {
      // Try fetching from Razorpay if not in mock store
      try {
        const razorpayOrder = (await this.request(
          'GET',
          `/orders/${orderId}`
        )) as RazorpayOrderResponse;
        if (razorpayOrder) {
          const mapped: PaymentOrder = {
            id: crypto.randomUUID(),
            orderId: razorpayOrder.id,
            amount: razorpayOrder.amount / 100,
            currency: razorpayOrder.currency,
            status: 'created',
            createdAt: new Date(razorpayOrder.created_at * 1000),
          };
          this.storeOrder(mapped);
        }
      } catch {
        throw new AppError('Payment order not found', 404);
      }
    }

    const paymentId = `pay_test_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    const signature = crypto
      .createHmac('sha256', this.apiSecret)
      .update(`${orderId}|${paymentId}`)
      .digest('hex');

    logger.info('Mock payment success simulated', { orderId, paymentId });

    return { paymentId, signature };
  }

  /**
   * Simulate a payment failure (local dev/testing only).
   */
  // eslint-disable-next-line @typescript-eslint/require-await
  async simulatePaymentFailure(
    orderId: string,
    errorCode: string = 'PAYMENT_FAILED'
  ): Promise<void> {
    const order = this.getMockOrder(orderId);

    if (!order) {
      throw new AppError('Payment order not found', 404);
    }

    order.status = 'failed';
    this.mockOrders.set(orderId, order);

    logger.info('Mock payment failure simulated', { orderId, errorCode });
  }
}
