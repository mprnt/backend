import dotenv from 'dotenv';

dotenv.config();

export interface Environment {
  node_env: string;
  port: number;
  api_version: string;
  database: {
    url: string;
    host: string;
    port: number;
    name: string;
    user: string;
    password: string;
    pool_min: number;
    pool_max: number;
  };
  jwt: {
    secret: string;
    access_token_expiry: string;
    refresh_token_expiry: string;
  };
  security: {
    bcrypt_rounds: number;
    rate_limit_window_ms: number;
    rate_limit_max_requests: number;
    session_timeout_minutes: number;
    /** Extra time a session gets once a payment order is created for it. */
    session_payment_grace_minutes: number;
    /** 32-byte key, base64. Encrypts shop bank account numbers at rest. Null until configured. */
    payout_encryption_key: string | null;
    /** 32-byte key, base64. Encrypts super-admin TOTP secrets at rest. Null until configured. */
    mfa_encryption_key: string | null;
  };
  cors: {
    origin: string[];
    credentials: boolean;
  };
  storage: {
    type: string;
    aws_region: string;
    aws_access_key_id: string;
    aws_secret_access_key: string;
    s3_bucket_name: string;
    s3_endpoint?: string;
  };
  upload: {
    max_file_size_mb: number;
    allowed_file_types: string[];
    upload_path: string;
  };
  payment: {
    gateway: string;
    razorpay_key_id: string;
    razorpay_key_secret: string;
    razorpay_webhook_secret: string;
    allow_test_payments: boolean;
  };
  logging: {
    level: string;
    file_path: string;
    pretty_logs: boolean;
  };
  websocket: {
    port: number;
    path: string;
  };
  admin: {
    access_token_ttl: string;
    access_token_ttl_seconds: number;
    refresh_token_ttl_seconds: number;
    login_rate_limit_max: number;
    proxy_secret: string;
  };
  printer: {
    provisioning_token: string;
    job_lease_seconds: number;
    document_url_ttl_seconds: number;
    heartbeat_timeout_seconds: number;
    /** A paid job must be printed within this many minutes of payment, or it fails for refund. */
    print_window_minutes: number;
    /**
     * When false, a kiosk is offered for sessions even if its printer has not
     * sent a heartbeat. For testing only: production must run with it true.
     */
    heartbeat_required: boolean;
  };
  thresholds: {
    inactive_shop_days: number;
    refund_candidate_minutes: number;
    printer_offline_warn_minutes: number;
  };
}

/** A positive integer from the environment, or the fallback when unset or invalid. */
export function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = parseInt(value ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** Comma-separated origins; spaces around commas and empty entries are ignored. */
export function parseOrigins(value: string): string[] {
  return value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

const env: Environment = {
  node_env: process.env.NODE_ENV || 'development',
  port: parseInt(process.env.PORT || '3000', 10),
  api_version: process.env.API_VERSION || 'v1',
  database: {
    url: process.env.DATABASE_URL || '',
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT || '5432', 10),
    name: process.env.DB_NAME || 'mprnt',
    user: process.env.DB_USER || 'mprnt_user',
    password: process.env.DB_PASSWORD || '',
    pool_min: parseInt(process.env.DB_POOL_MIN || '2', 10),
    pool_max: parseInt(process.env.DB_POOL_MAX || '20', 10),
  },
  jwt: {
    secret: process.env.JWT_SECRET || 'change_this_secret',
    access_token_expiry: process.env.JWT_ACCESS_TOKEN_EXPIRY || '15m',
    refresh_token_expiry: process.env.JWT_REFRESH_TOKEN_EXPIRY || '7d',
  },
  security: {
    bcrypt_rounds: parseInt(process.env.BCRYPT_ROUNDS || '12', 10),
    rate_limit_window_ms: parseInt(process.env.RATE_LIMIT_WINDOW_MS || '60000', 10),
    rate_limit_max_requests: parseInt(process.env.RATE_LIMIT_MAX_REQUESTS || '100', 10),
    // How long a customer has from scanning the QR to paying.
    session_timeout_minutes: positiveInt(process.env.SESSION_TIMEOUT_MINUTES, 15),
    // A customer who opened checkout near the end of the window must not lose
    // their upload while the payment (e.g. UPI) is still settling.
    session_payment_grace_minutes: positiveInt(process.env.SESSION_PAYMENT_GRACE_MINUTES, 15),
    payout_encryption_key: process.env.PAYOUT_ENCRYPTION_KEY || null,
    mfa_encryption_key: process.env.MFA_ENCRYPTION_KEY || null,
  },
  cors: {
    origin: parseOrigins(process.env.CORS_ORIGIN || 'http://localhost:3000'),
    credentials: process.env.CORS_CREDENTIALS === 'true',
  },
  storage: {
    type: process.env.STORAGE_TYPE || 's3',
    aws_region: process.env.AWS_REGION || 'us-east-1',
    aws_access_key_id: process.env.AWS_ACCESS_KEY_ID || '',
    aws_secret_access_key: process.env.AWS_SECRET_ACCESS_KEY || '',
    s3_bucket_name: process.env.S3_BUCKET_NAME || 'mprnt-documents',
    s3_endpoint: process.env.S3_ENDPOINT,
  },
  upload: {
    max_file_size_mb: parseInt(process.env.MAX_FILE_SIZE_MB || '10', 10),
    allowed_file_types: (
      process.env.ALLOWED_FILE_TYPES || 'application/pdf,image/png,image/jpeg'
    ).split(','),
    upload_path: process.env.UPLOAD_PATH || '/tmp/uploads',
  },
  payment: {
    gateway: process.env.PAYMENT_GATEWAY || 'razorpay',
    razorpay_key_id: process.env.RAZORPAY_KEY_ID || '',
    razorpay_key_secret: process.env.RAZORPAY_KEY_SECRET || '',
    razorpay_webhook_secret: process.env.RAZORPAY_WEBHOOK_SECRET || '',
    // Lets production run on an rzp_test_ key while the deployment is still being
    // tested. Remove it at launch.
    allow_test_payments: process.env.ALLOW_TEST_PAYMENTS === 'true',
  },
  logging: {
    level: process.env.LOG_LEVEL || 'info',
    file_path: process.env.LOG_FILE_PATH || 'logs/app.log',
    pretty_logs: process.env.PRETTY_LOGS === 'true',
  },
  websocket: {
    port: parseInt(process.env.WS_PORT || '3001', 10),
    path: process.env.WS_PATH || '/api/v1/ws',
  },
  admin: {
    // Short-lived so a leaked access token has a small blast radius.
    access_token_ttl: process.env.ADMIN_ACCESS_TOKEN_TTL || '15m',
    access_token_ttl_seconds: parseInt(process.env.ADMIN_ACCESS_TOKEN_TTL_SECONDS || '900', 10),
    // Refresh tokens are revocable, so they can safely live much longer.
    refresh_token_ttl_seconds: parseInt(
      process.env.ADMIN_REFRESH_TOKEN_TTL_SECONDS || String(7 * 24 * 3600),
      10
    ),
    login_rate_limit_max: parseInt(process.env.ADMIN_LOGIN_RATE_LIMIT_MAX || '10', 10),
    // Shared with the admin dashboard so it can relay each admin's real IP.
    // Unset = the dashboard's own IP is recorded for every admin. See
    // middleware/trustedProxy.ts.
    proxy_secret: process.env.ADMIN_PROXY_SECRET || '',
  },
  printer: {
    // Shared secret a Raspberry Pi presents once to enroll itself and receive its own API key.
    provisioning_token: process.env.PRINTER_PROVISIONING_TOKEN || '',
    // How long a printer may hold a claimed job before the reaper requeues it.
    job_lease_seconds: parseInt(process.env.PRINTER_JOB_LEASE_SECONDS || '900', 10),
    // Lifetime of the pre-signed S3 URL handed to the Pi. Short by design.
    document_url_ttl_seconds: parseInt(process.env.PRINTER_DOCUMENT_URL_TTL_SECONDS || '900', 10),
    // No heartbeat for this long => printer marked offline and stops receiving jobs.
    heartbeat_timeout_seconds: parseInt(process.env.PRINTER_HEARTBEAT_TIMEOUT_SECONDS || '180', 10),
    // Counted from payment. Within it a job may be retried; after it, the job fails for refund.
    print_window_minutes: positiveInt(process.env.PRINT_WINDOW_MINUTES, 15),
    heartbeat_required: process.env.PRINTER_HEARTBEAT_REQUIRED !== 'false',
  },
  // Operational thresholds for the dashboards. Defaults are deliberately
  // conservative starting points, meant to be tuned once real traffic exists.
  thresholds: {
    // A shop with no paid job for this many days is flagged inactive — the
    // earliest signal of churn or a kiosk that has quietly stopped working.
    inactive_shop_days: parseInt(process.env.INACTIVE_SHOP_DAYS || '3', 10),
    // A paid job still unprinted after this long is flagged as a refund candidate.
    refund_candidate_minutes: parseInt(process.env.REFUND_CANDIDATE_MINUTES || '60', 10),
    // A printer silent for this long is highlighted in the fleet view.
    printer_offline_warn_minutes: parseInt(process.env.PRINTER_OFFLINE_WARN_MINUTES || '15', 10),
  },
};

/**
 * Settings production refuses to start without. An rzp_test_ key is accepted
 * only with ALLOW_TEST_PAYMENTS=true; a missing key never is, because it
 * silently selects in-memory mock payments.
 */
export function missingProductionSettings(config: Environment): string[] {
  const missing: string[] = [];
  if (!config.printer.provisioning_token) missing.push('PRINTER_PROVISIONING_TOKEN');
  if (config.jwt.secret === 'change_this_secret') missing.push('JWT_SECRET');
  const keyId = config.payment.razorpay_key_id;
  const testKeyAllowed = config.payment.allow_test_payments && keyId.startsWith('rzp_test_');
  if (!keyId.startsWith('rzp_live_') && !testKeyAllowed) {
    missing.push(
      'RAZORPAY_KEY_ID (an rzp_live_ key, or an rzp_test_ key with ALLOW_TEST_PAYMENTS=true)'
    );
  }
  if (!config.payment.razorpay_key_secret) missing.push('RAZORPAY_KEY_SECRET');
  // Without it the webhook answers 503, and a customer who closes the browser
  // mid-checkout is charged but their job is never queued.
  if (!config.payment.razorpay_webhook_secret) missing.push('RAZORPAY_WEBHOOK_SECRET');
  return missing;
}

/**
 * Fail closed: development-only endpoints and mock payments are available only
 * when NODE_ENV is explicitly `development` or `test`. Any other value (including
 * unset or misspelled, which previously fell through to "not production") is
 * treated as a deployed environment.
 */
export function allowsDevelopmentEndpoints(nodeEnv: string): boolean {
  return nodeEnv === 'development' || nodeEnv === 'test';
}

if (!allowsDevelopmentEndpoints(env.node_env)) {
  const missing = missingProductionSettings(env);
  if (missing.length > 0) {
    throw new Error(
      `Refusing to start in production without: ${missing.join(', ')}. ` +
        'These guard the printer enrollment and admin endpoints, and live payments.'
    );
  }
  if (env.payment.razorpay_key_id.startsWith('rzp_test_')) {
    // The logger imports this module, so it cannot be used here.
    // eslint-disable-next-line no-console
    console.warn(
      'WARNING: running in production with a Razorpay TEST key (ALLOW_TEST_PAYMENTS=true). ' +
        'No real money will be collected.'
    );
  }
}

export default env;
