import { WebSocketServer, WebSocket } from 'ws';
import { IncomingMessage, Server as HTTPServer } from 'http';
import env from '../config/environment';
import logger from '../utils/logger';

/** A client may follow only a few jobs at once (the customer app follows one). */
const MAX_SUBSCRIPTIONS_PER_CLIENT = 5;
/** Subscribe/unsubscribe messages are tiny; anything larger is refused by the server. */
const MAX_MESSAGE_BYTES = 4096;
const JOB_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface ClientState {
  ws: WebSocket;
  jobIds: Set<string>;
}

export class WebSocketService {
  private wss: WebSocketServer | null = null;
  private clients: Map<string, ClientState> = new Map();
  private subscriptions: Map<string, Set<string>> = new Map(); // jobId -> Set of client IDs

  initialize(httpServer: HTTPServer, path: string): void {
    this.wss = new WebSocketServer({
      server: httpServer,
      path,
      maxPayload: MAX_MESSAGE_BYTES,
      verifyClient: (info: { origin?: string; req: IncomingMessage }) => this.originAllowed(info),
    });

    this.wss.on('connection', (ws: WebSocket) => {
      const clientId = this.generateClientId();
      this.clients.set(clientId, { ws, jobIds: new Set() });
      logger.info('WebSocket client connected', { clientId });

      ws.on('message', (message: Buffer | string) => {
        try {
          const data: unknown = JSON.parse(message.toString());
          this.handleMessage(clientId, ws, data);
        } catch {
          logger.warn('Invalid WebSocket message', { clientId });
          ws.send(JSON.stringify({ type: 'error', message: 'Invalid message format' }));
        }
      });

      ws.on('close', () => {
        this.handleDisconnect(clientId);
        logger.info('WebSocket client disconnected', { clientId });
      });

      ws.on('error', () => {
        logger.warn('WebSocket error', { clientId });
      });
    });

    logger.info('WebSocket server initialized', { path });
  }

  /**
   * Browser clients must come from a configured origin (cross-site WebSocket
   * hijacking defence). Requests without an Origin header are non-browser
   * clients; they still need a job id that exists to receive anything.
   */
  private originAllowed(info: { origin?: string }): boolean {
    if (!info.origin) return true;
    const allowed = env.cors.origin.includes(info.origin);
    if (!allowed) {
      logger.warn('WebSocket connection refused: origin not allowed', { origin: info.origin });
    }
    return allowed;
  }

  private handleMessage(clientId: string, ws: WebSocket, data: unknown): void {
    if (!data || typeof data !== 'object') {
      ws.send(JSON.stringify({ type: 'error', message: 'Invalid message format' }));
      return;
    }
    const msg = data as { type?: unknown; jobId?: unknown };

    if (msg.type === 'subscribe') {
      this.subscribe(clientId, ws, msg.jobId);
    } else if (msg.type === 'unsubscribe') {
      this.unsubscribe(clientId, msg.jobId);
    }
  }

  private subscribe(clientId: string, ws: WebSocket, jobId: unknown): void {
    const client = this.clients.get(clientId);
    if (!client) return;

    if (typeof jobId !== 'string' || !JOB_ID_RE.test(jobId)) {
      ws.send(JSON.stringify({ type: 'error', message: 'Invalid job id' }));
      return;
    }
    if (!client.jobIds.has(jobId) && client.jobIds.size >= MAX_SUBSCRIPTIONS_PER_CLIENT) {
      ws.send(JSON.stringify({ type: 'error', message: 'Too many subscriptions' }));
      return;
    }

    client.jobIds.add(jobId);
    if (!this.subscriptions.has(jobId)) {
      this.subscriptions.set(jobId, new Set());
    }
    this.subscriptions.get(jobId)!.add(clientId);

    ws.send(JSON.stringify({ type: 'subscribed', jobId, message: `Subscribed to job ${jobId}` }));
    logger.info('Client subscribed to job', { clientId, jobId });
  }

  private unsubscribe(clientId: string, jobId: unknown): void {
    if (typeof jobId !== 'string') return;
    const client = this.clients.get(clientId);
    client?.jobIds.delete(jobId);

    const subscribers = this.subscriptions.get(jobId);
    if (subscribers) {
      subscribers.delete(clientId);
      if (subscribers.size === 0) {
        this.subscriptions.delete(jobId);
      }
    }
    logger.info('Client unsubscribed from job', { clientId, jobId });
  }

  private handleDisconnect(clientId: string): void {
    const client = this.clients.get(clientId);
    if (client) {
      for (const jobId of Array.from(client.jobIds)) {
        this.unsubscribe(clientId, jobId);
      }
    }
    this.clients.delete(clientId);
  }

  broadcastJobStatus(jobId: string, status: string, data?: Record<string, unknown>): void {
    const subscribers = this.subscriptions.get(jobId);

    if (!subscribers || subscribers.size === 0) {
      return;
    }

    const message = JSON.stringify({
      type: 'job-status',
      jobId,
      status,
      data,
      timestamp: new Date().toISOString(),
    });

    subscribers.forEach((clientId) => {
      const client = this.clients.get(clientId);
      if (client && client.ws.readyState === WebSocket.OPEN) {
        client.ws.send(message);
      }
    });

    logger.debug('Broadcasted job status', { jobId, status, subscribers: subscribers.size });
  }

  private generateClientId(): string {
    return `client_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
  }

  getStats(): { connectedClients: number; subscribedJobs: number } {
    return {
      connectedClients: this.clients.size,
      subscribedJobs: this.subscriptions.size,
    };
  }
}

export const websocketService = new WebSocketService();
