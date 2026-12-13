import { EventEmitter } from 'events';
import { Client } from 'pg';
import type { PoolClient } from 'pg';
import logger from '../utils/logger';

/**
 * Live updates for the shop's cash approval screen. Postgres NOTIFY carries each change, so
 * every backend instance hears every shop's events and no extra service is needed. A change
 * is only announced once its transaction has committed, because NOTIFY is delivered at commit.
 */

export const CASH_CHANNEL = 'cash_approvals';

export type CashEventKind = 'created' | 'approved' | 'rejected' | 'cancelled' | 'expired';

export interface CashApprovalEvent {
  organizationId: string;
  orderId: string;
  orderCode: string;
  event: CashEventKind;
}

/** Announce a change from inside the transaction that made it. */
export async function publishCashEvent(
  client: Pick<PoolClient, 'query'>,
  event: CashApprovalEvent
): Promise<void> {
  await client.query(`SELECT pg_notify($1, $2)`, [CASH_CHANNEL, JSON.stringify(event)]);
}

class CashApprovalEvents {
  private emitter = new EventEmitter();
  private listener: Client | null = null;
  private connectionString: string | null = null;
  private stopped = true;

  constructor() {
    this.emitter.setMaxListeners(0);
  }

  /** One listening connection per process, shared by every open stream. */
  async start(connectionString: string): Promise<void> {
    this.connectionString = connectionString;
    this.stopped = false;
    await this.connect();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    const current = this.listener;
    this.listener = null;
    if (current) await current.end().catch(() => undefined);
  }

  /** Calls `handler` for each event for this shop. Returns the function that stops it. */
  subscribe(organizationId: string, handler: (event: CashApprovalEvent) => void): () => void {
    this.emitter.on(organizationId, handler);
    return () => this.emitter.off(organizationId, handler);
  }

  private async connect(): Promise<void> {
    const client = new Client({ connectionString: this.connectionString! });

    client.on('notification', (message) => {
      if (message.channel !== CASH_CHANNEL || !message.payload) return;
      try {
        const event = JSON.parse(message.payload) as CashApprovalEvent;
        this.emitter.emit(event.organizationId, event);
      } catch (error) {
        logger.warn('Ignoring malformed cash approval event', { error: String(error) });
      }
    });

    const lost = () => {
      if (this.listener !== client) return;
      this.listener = null;
      this.scheduleReconnect();
    };
    client.on('error', (error) => {
      logger.error('Cash approval listener error', { error: String(error) });
      lost();
    });
    client.on('end', lost);

    await client.connect();
    await client.query(`LISTEN ${CASH_CHANNEL}`);
    this.listener = client;
  }

  private scheduleReconnect(): void {
    if (this.stopped) return;
    setTimeout(() => {
      if (this.stopped || this.listener) return;
      this.connect().catch((error) => {
        logger.error('Cash approval listener could not reconnect', { error: String(error) });
        this.scheduleReconnect();
      });
    }, 2000);
  }
}

export const cashApprovalEvents = new CashApprovalEvents();
