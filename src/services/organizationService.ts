import { Database, QueryResultRow, db } from '../config/database';
import { AppError } from '../utils/errors';
import {
  DetailsSource,
  Organization,
  OrganizationStatus,
  PayoutDetails,
  PaymentMode,
} from '../types/admin';
import { BusinessModelId } from '../types/businessModels';
import logger from '../utils/logger';
import { PayoutInput, addPayoutAssignments } from './payoutDetails';
import { decryptSecret, encryptSecret } from '../utils/payoutCrypto';
import env from '../config/environment';
import { RazorpayService } from './razorpayService';

interface OrganizationRow extends QueryResultRow {
  id: string;
  name: string;
  slug: string;
  status: OrganizationStatus;
  business_model: BusinessModelId | null;
  payment_mode: PaymentMode;
  payment_mode_until?: string | null;
  razorpay_key_id?: string | null;
  razorpay_connected_at?: Date | null;
  timezone: string;
  contact_email: string | null;
  contact_phone: string | null;
  contact_updated_at?: Date | null;
  contact_updated_by_scope?: DetailsSource | null;
  bank_account_holder?: string | null;
  bank_name?: string | null;
  bank_ifsc?: string | null;
  bank_account_last4?: string | null;
  upi_id?: string | null;
  payout_updated_at?: Date | null;
  payout_updated_by_scope?: DetailsSource | null;
  kiosk_count?: string;
  admin_count?: string;
  created_at: Date;
}

interface CountRow extends QueryResultRow {
  count: string;
}

/**
 * What a shop may know about itself.
 *
 * Deliberately a separate, explicit shape rather than the Organization type:
 * that one is the platform's view of a partner (slug, commercial model, notes),
 * none of which belongs on a shop's own dashboard.
 */
export interface ShopProfile {
  name: string;
  status: OrganizationStatus;
  timezone: string;
  contactEmail: string | null;
  contactPhone: string | null;
  contactUpdatedBy: DetailsSource | null;
  contactUpdatedAt: string | null;
  /** The bank and UPI details. The date is ISO text, as the rest of this shape is. */
  payout: Omit<PayoutDetails, 'updatedAt'> & { updatedAt: string | null };
  /** Whose Razorpay account takes this shop's payments. */
  payment: {
    mode: PaymentMode;
    /** A note: until when the shop is on MPRNT's account. Nothing acts on it. */
    modeUntil: string | null;
    /** The shop's own key id (not secret), or null if none is connected. */
    keyId: string | null;
    connectedAt: string | null;
  };
  /** When the shop joined, as UTC ISO text (formatted in SQL, host-tz independent). */
  memberSince: string;
  fleet: { qrPoints: number; printers: number; stations: number };
  /** Everything since joining. Revenue is paid jobs, as on the other reports. */
  lifetime: {
    revenue: number;
    paidJobs: number;
    completedJobs: number;
    pagesPrinted: number;
    firstSaleAt: string | null;
  };
}

interface ShopProfileRow extends QueryResultRow {
  payment_mode: PaymentMode | null;
  payment_mode_until: string | null;
  razorpay_key_id: string | null;
  razorpay_connected_at: string | null;
  name: string;
  status: OrganizationStatus;
  timezone: string;
  contact_email: string | null;
  contact_phone: string | null;
  contact_updated_by_scope: DetailsSource | null;
  contact_updated_at: string | null;
  bank_account_holder: string | null;
  bank_name: string | null;
  bank_ifsc: string | null;
  bank_account_last4: string | null;
  upi_id: string | null;
  payout_updated_by_scope: DetailsSource | null;
  payout_updated_at: string | null;
  member_since: string;
  qr_points: string;
  printers: string;
  stations: string;
  revenue: string;
  paid_jobs: string;
  completed_jobs: string;
  pages_printed: string;
  first_sale_at: string | null;
}

interface KioskListRow extends QueryResultRow {
  id: string;
  kiosk_id: string;
  name: string;
  location: string;
  status: string;
  organization_id: string;
  organization_name: string | null;
  printers_online: string;
  printers_total: string;
}

export class OrganizationService {
  constructor(private database: Database = db) {}

  private slugify(name: string): string {
    return name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48);
  }

  private map(row: OrganizationRow): Organization {
    return {
      id: row.id,
      name: row.name,
      slug: row.slug,
      status: row.status,
      businessModel: row.business_model ?? null,
      paymentMode: row.payment_mode ?? 'platform',
      paymentModeUntil: row.payment_mode_until ?? null,
      razorpayKeyId: row.razorpay_key_id ?? null,
      razorpayConnectedAt: row.razorpay_connected_at ?? null,
      timezone: row.timezone,
      contactEmail: row.contact_email,
      contactPhone: row.contact_phone,
      contactUpdatedBy: row.contact_updated_by_scope ?? null,
      contactUpdatedAt: row.contact_updated_at ?? null,
      payout: {
        bankAccountHolder: row.bank_account_holder ?? null,
        bankName: row.bank_name ?? null,
        bankIfsc: row.bank_ifsc ?? null,
        bankAccountLast4: row.bank_account_last4 ?? null,
        upiId: row.upi_id ?? null,
        updatedBy: row.payout_updated_by_scope ?? null,
        updatedAt: row.payout_updated_at ?? null,
      },
      kioskCount: row.kiosk_count !== undefined ? parseInt(row.kiosk_count) : undefined,
      adminCount: row.admin_count !== undefined ? parseInt(row.admin_count) : undefined,
      createdAt: row.created_at,
    };
  }

  async create(params: {
    name: string;
    /** Required: whose Razorpay account takes this partner's payments. */
    paymentMode: PaymentMode;
    /** A note for the team (YYYY-MM-DD). Nothing acts on it. */
    paymentModeUntil?: string | null;
    businessModel?: BusinessModelId | null;
    timezone?: string;
    contactEmail?: string;
    contactPhone?: string;
    notes?: string;
  }): Promise<Organization> {
    const base = this.slugify(params.name);
    if (!base) {
      throw new AppError('Organization name must contain at least one letter or digit', 400);
    }

    // Slugs must be unique among live organizations; append a suffix if taken.
    let slug = base;
    for (let attempt = 1; attempt < 50; attempt++) {
      const clash = await this.database.query(
        `SELECT 1 FROM organizations WHERE slug = $1 AND deleted_at IS NULL`,
        [slug]
      );
      if (clash.rows.length === 0) break;
      slug = `${base}-${attempt + 1}`;
    }

    const result = await this.database.query<OrganizationRow>(
      `INSERT INTO organizations
         (name, slug, business_model, payment_mode, payment_mode_until, timezone, contact_email, contact_phone, notes)
       VALUES ($1, $2, $3, $4, $5, COALESCE($6, 'Asia/Kolkata'), $7, $8, $9)
       RETURNING *`,
      [
        params.name,
        slug,
        params.businessModel ?? null,
        params.paymentMode,
        params.paymentModeUntil ?? null,
        params.timezone ?? null,
        params.contactEmail ?? null,
        params.contactPhone ?? null,
        params.notes ?? null,
      ]
    );

    logger.info('Organization created', { id: result.rows[0].id, slug });
    return this.map(result.rows[0]);
  }

  async list(
    params: {
      status?: OrganizationStatus;
      search?: string;
      /** 'none' selects partners with no model recorded yet. */
      businessModel?: BusinessModelId | 'none';
    } = {}
  ): Promise<Organization[]> {
    const conditions = ['o.deleted_at IS NULL'];
    const args: unknown[] = [];

    if (params.status) {
      args.push(params.status);
      conditions.push(`o.status = $${args.length}`);
    }
    if (params.search) {
      args.push(`%${params.search}%`);
      conditions.push(`(o.name ILIKE $${args.length} OR o.slug ILIKE $${args.length})`);
    }
    if (params.businessModel === 'none') {
      conditions.push('o.business_model IS NULL');
    } else if (params.businessModel) {
      args.push(params.businessModel);
      conditions.push(`o.business_model = $${args.length}`);
    }

    const result = await this.database.query<OrganizationRow>(
      `SELECT o.*,
              (SELECT COUNT(*) FROM kiosks k WHERE k.organization_id = o.id) AS kiosk_count,
              (SELECT COUNT(*) FROM admin_users au
                WHERE au.organization_id = o.id AND au.deleted_at IS NULL) AS admin_count
         FROM organizations o
        WHERE ${conditions.join(' AND ')}
        ORDER BY o.created_at DESC`,
      args
    );

    return result.rows.map((r) => this.map(r));
  }

  /**
   * The signed-in shop's own profile and lifetime figures.
   *
   * Takes the organization id from the authenticated principal and from
   * nowhere else: there is no parameter, query string or body field that can
   * point it at a different shop. Every subquery below is bound to that one id.
   */
  async getOwnProfile(organizationId: string): Promise<ShopProfile> {
    const result = await this.database.query<ShopProfileRow>(
      `SELECT o.name, o.status, o.timezone, o.contact_email, o.contact_phone,
              o.contact_updated_by_scope,
              to_char(o.contact_updated_at, 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS contact_updated_at,
              o.bank_account_holder, o.bank_name, o.bank_ifsc, o.bank_account_last4, o.upi_id,
              o.payout_updated_by_scope,
              to_char(o.payout_updated_at, 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS payout_updated_at,
              o.payment_mode,
              to_char(o.payment_mode_until, 'YYYY-MM-DD') AS payment_mode_until,
              o.razorpay_key_id,
              to_char(o.razorpay_connected_at, 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS razorpay_connected_at,
              to_char(o.created_at, 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS member_since,
              (SELECT COUNT(*) FROM kiosks k WHERE k.organization_id = o.id) AS qr_points,
              (SELECT COUNT(*) FROM printers p JOIN kiosks k ON k.id = p.kiosk_id
                WHERE k.organization_id = o.id AND p.revoked_at IS NULL) AS printers,
              (SELECT COUNT(*) FROM printers p JOIN kiosks k ON k.id = p.kiosk_id
                WHERE k.organization_id = o.id AND p.revoked_at IS NULL AND p.is_station) AS stations,
              COALESCE(j.revenue, 0)        AS revenue,
              COALESCE(j.paid_jobs, 0)      AS paid_jobs,
              COALESCE(j.completed_jobs, 0) AS completed_jobs,
              COALESCE(j.pages_printed, 0)  AS pages_printed,
              to_char(j.first_sale, 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS first_sale_at
         FROM organizations o
         LEFT JOIN LATERAL (
           SELECT SUM(pj.total_amount) FILTER (WHERE pj.payment_status = 'paid') AS revenue,
                  COUNT(*)             FILTER (WHERE pj.payment_status = 'paid') AS paid_jobs,
                  COUNT(*)             FILTER (WHERE pj.status = 'completed')    AS completed_jobs,
                  SUM(pj.printed_pages)                                          AS pages_printed,
                  MIN(pj.created_at)   FILTER (WHERE pj.payment_status = 'paid') AS first_sale
             FROM print_jobs pj
            WHERE pj.organization_id = o.id
         ) j ON true
        WHERE o.id = $1 AND o.deleted_at IS NULL`,
      [organizationId]
    );

    const r = result.rows[0];
    if (!r) throw new AppError('Shop not found', 404);

    return {
      name: r.name,
      status: r.status,
      timezone: r.timezone,
      contactEmail: r.contact_email,
      contactPhone: r.contact_phone,
      contactUpdatedBy: r.contact_updated_by_scope,
      contactUpdatedAt: r.contact_updated_at,
      payout: {
        bankAccountHolder: r.bank_account_holder,
        bankName: r.bank_name,
        bankIfsc: r.bank_ifsc,
        bankAccountLast4: r.bank_account_last4,
        upiId: r.upi_id,
        updatedBy: r.payout_updated_by_scope,
        updatedAt: r.payout_updated_at,
      },
      payment: {
        mode: r.payment_mode === 'shop' ? 'shop' : 'platform',
        modeUntil: r.payment_mode_until ?? null,
        keyId: r.razorpay_key_id ?? null,
        connectedAt: r.razorpay_connected_at ?? null,
      },
      memberSince: r.member_since,
      fleet: {
        qrPoints: parseInt(r.qr_points) || 0,
        printers: parseInt(r.printers) || 0,
        stations: parseInt(r.stations) || 0,
      },
      lifetime: {
        revenue: Math.round((Number(r.revenue) || 0) * 100) / 100,
        paidJobs: parseInt(r.paid_jobs) || 0,
        completedJobs: parseInt(r.completed_jobs) || 0,
        pagesPrinted: parseInt(r.pages_printed) || 0,
        firstSaleAt: r.first_sale_at,
      },
    };
  }

  async getById(id: string): Promise<Organization> {
    const result = await this.database.query<OrganizationRow>(
      `SELECT o.*,
              (SELECT COUNT(*) FROM kiosks k WHERE k.organization_id = o.id) AS kiosk_count,
              (SELECT COUNT(*) FROM admin_users au
                WHERE au.organization_id = o.id AND au.deleted_at IS NULL) AS admin_count
         FROM organizations o
        WHERE o.id = $1 AND o.deleted_at IS NULL`,
      [id]
    );

    if (result.rows.length === 0) {
      throw new AppError('Organization not found', 404);
    }

    return this.map(result.rows[0]);
  }

  /**
   * `scope` records who set the contact details. The platform's edit passes 'platform';
   * a shop's own edit passes 'shop', so the platform can see the shop changed them.
   */
  async update(
    id: string,
    params: {
      name?: string;
      businessModel?: BusinessModelId | null;
      paymentMode?: PaymentMode;
      /** A date (YYYY-MM-DD) or null to clear. A note for the team; nothing acts on it. */
      paymentModeUntil?: string | null;
      timezone?: string;
      /** null clears the field. */
      contactEmail?: string | null;
      contactPhone?: string | null;
      notes?: string;
    },
    scope: DetailsSource = 'platform'
  ): Promise<Organization> {
    const sets: string[] = [];
    const args: unknown[] = [id];

    const assign = (column: string, value: unknown) => {
      if (value !== undefined) {
        args.push(value);
        sets.push(`${column} = $${args.length}`);
      }
    };

    assign('name', params.name);
    assign('business_model', params.businessModel);
    assign('payment_mode', params.paymentMode);
    assign('payment_mode_until', params.paymentModeUntil);
    assign('timezone', params.timezone);
    assign('contact_email', params.contactEmail);
    assign('contact_phone', params.contactPhone);
    assign('notes', params.notes);

    if (sets.length === 0) {
      return this.getById(id);
    }

    if (params.contactEmail !== undefined || params.contactPhone !== undefined) {
      assign('contact_updated_by_scope', scope);
      sets.push('contact_updated_at = NOW()');
    }

    sets.push('updated_at = NOW()');

    const result = await this.database.query<OrganizationRow>(
      `UPDATE organizations SET ${sets.join(', ')}
        WHERE id = $1 AND deleted_at IS NULL
        RETURNING *`,
      args
    );

    if (result.rows.length === 0) {
      throw new AppError('Organization not found', 404);
    }

    return this.map(result.rows[0]);
  }

  /** The shop turns cash on or off and sets the most one cash order may be for. */
  async setCashSettings(
    id: string,
    settings: { enabled: boolean; maxAmount: number }
  ): Promise<void> {
    const result = await this.database.query(
      `UPDATE organizations
          SET cash_enabled = $2, cash_max_amount = $3, updated_at = NOW()
        WHERE id = $1 AND deleted_at IS NULL`,
      [id, settings.enabled, settings.maxAmount]
    );
    if (result.rowCount === 0) {
      throw new AppError('Shop not found', 404);
    }
  }

  /**
   * Stores a shop's Razorpay key id and secret for its own payments. The secret is
   * encrypted; passing null for the key id clears both.
   */
  async setRazorpayKeys(
    id: string,
    keys: { keyId: string; keySecret: string } | null
  ): Promise<Organization> {
    // A pair is only stored once Razorpay has accepted it, so a bad pair never replaces a working one.
    if (keys) {
      // MPRNT's own key pair lives only on the server. A shop saved with it would share
      // MPRNT's Razorpay account, so generating or replacing either pair could break the other.
      if (keys.keyId === env.payment.razorpay_key_id) {
        throw new AppError(
          "This is MPRNT's own Razorpay key. A shop needs a key pair from its own Razorpay account.",
          400,
          'RAZORPAY_KEY_IS_PLATFORM'
        );
      }
      await new RazorpayService(keys).verifyCredentials();
    }
    const result = await this.database.query<OrganizationRow>(
      `UPDATE organizations
          SET razorpay_key_id = $2,
              razorpay_key_secret_enc = $3,
              razorpay_connected_at = $4,
              updated_at = NOW()
        WHERE id = $1 AND deleted_at IS NULL
        RETURNING *`,
      [
        id,
        keys?.keyId ?? null,
        keys ? encryptSecret(keys.keySecret) : null,
        keys ? new Date() : null,
      ]
    );
    if (result.rows.length === 0) {
      throw new AppError('Organization not found', 404);
    }
    logger.info('Shop Razorpay keys updated', { organizationId: id, connected: keys !== null });
    return this.map(result.rows[0]);
  }

  /**
   * The shop's own Razorpay key pair, decrypted, for the payment flow only. Null when the
   * shop has not connected an account. Never sent back to a client.
   */
  async getRazorpayCredentials(id: string): Promise<{ keyId: string; keySecret: string } | null> {
    const result = await this.database.query<{
      razorpay_key_id: string | null;
      razorpay_key_secret_enc: string | null;
    }>(`SELECT razorpay_key_id, razorpay_key_secret_enc FROM organizations WHERE id = $1`, [id]);
    const row = result.rows[0];
    if (!row || !row.razorpay_key_id || !row.razorpay_key_secret_enc) return null;
    return { keyId: row.razorpay_key_id, keySecret: decryptSecret(row.razorpay_key_secret_enc) };
  }

  /**
   * Sets a shop's bank and UPI details. Fields left out are not touched; a field sent
   * empty is cleared. `scope` records whether MPRNT or the shop entered them.
   */
  async updatePayout(id: string, input: PayoutInput, scope: DetailsSource): Promise<Organization> {
    const sets: string[] = [];
    const args: unknown[] = [id];

    if (Object.values(input).every((v) => v === undefined)) {
      return this.getById(id);
    }

    addPayoutAssignments(input, scope, args, sets);
    sets.push('updated_at = NOW()');

    const result = await this.database.query<OrganizationRow>(
      `UPDATE organizations SET ${sets.join(', ')}
        WHERE id = $1 AND deleted_at IS NULL
        RETURNING *`,
      args
    );

    if (result.rows.length === 0) {
      throw new AppError('Organization not found', 404);
    }

    logger.info('Shop payout details updated', { organizationId: id, scope });
    return this.map(result.rows[0]);
  }

  /**
   * Suspending a shop blocks its staff from signing in and stops its kiosks
   * taking new work, without destroying any history.
   */
  async setStatus(id: string, status: OrganizationStatus): Promise<Organization> {
    const result = await this.database.query<OrganizationRow>(
      `UPDATE organizations SET status = $2, updated_at = NOW()
        WHERE id = $1 AND deleted_at IS NULL
        RETURNING *`,
      [id, status]
    );

    if (result.rows.length === 0) {
      throw new AppError('Organization not found', 404);
    }

    if (status === 'suspended') {
      // Cut live sessions immediately rather than waiting for tokens to expire.
      await this.database.query(
        `UPDATE admin_refresh_tokens SET revoked_at = NOW()
          WHERE revoked_at IS NULL
            AND admin_user_id IN (SELECT id FROM admin_users WHERE organization_id = $1)`,
        [id]
      );
    }

    logger.warn('Organization status changed', { id, status });
    return this.map(result.rows[0]);
  }

  /**
   * Soft delete. Refuses while kiosks are still attached, because orphaning a
   * live kiosk would leave printers serving a shop that no longer exists.
   */
  async softDelete(id: string): Promise<void> {
    const kiosks = await this.database.query<CountRow>(
      `SELECT COUNT(*) AS count FROM kiosks WHERE organization_id = $1`,
      [id]
    );

    if (parseInt(kiosks.rows[0].count) > 0) {
      throw new AppError('Reassign or remove this organization’s kiosks before deleting it', 409);
    }

    const result = await this.database.query(
      `UPDATE organizations SET deleted_at = NOW(), status = 'suspended', updated_at = NOW()
        WHERE id = $1 AND deleted_at IS NULL`,
      [id]
    );

    if (result.rowCount === 0) {
      throw new AppError('Organization not found', 404);
    }

    await this.database.query(
      `UPDATE admin_users SET deleted_at = NOW(), is_active = false, updated_at = NOW()
        WHERE organization_id = $1 AND deleted_at IS NULL`,
      [id]
    );

    await this.database.query(
      `UPDATE admin_refresh_tokens SET revoked_at = NOW()
        WHERE revoked_at IS NULL
          AND admin_user_id IN (SELECT id FROM admin_users WHERE organization_id = $1)`,
      [id]
    );

    logger.warn('Organization soft-deleted', { id });
  }

  /** Assign a kiosk to an organization, or move it between them. */
  async assignKiosk(kioskId: string, organizationId: string): Promise<void> {
    await this.getById(organizationId);

    const result = await this.database.query(
      `UPDATE kiosks SET organization_id = $2, updated_at = NOW() WHERE id = $1`,
      [kioskId, organizationId]
    );

    if (result.rowCount === 0) {
      throw new AppError('Kiosk not found', 404);
    }

    logger.info('Kiosk assigned to organization', { kioskId, organizationId });
  }

  async listKiosks(organizationId: string | null): Promise<unknown[]> {
    const scoped = organizationId !== null;
    const result = await this.database.query<KioskListRow>(
      `SELECT k.id, k.kiosk_id, k.name, k.location, k.status, k.organization_id,
              o.name AS organization_name,
              -- 'busy' is a printer mid-job, which is working; only offline or
              -- revoked means work cannot reach it.
              (SELECT COUNT(*) FROM printers p
                WHERE p.kiosk_id = k.id AND p.revoked_at IS NULL
                  AND p.status IN ('online', 'busy')) AS printers_online,
              (SELECT COUNT(*) FROM printers p
                WHERE p.kiosk_id = k.id AND p.revoked_at IS NULL) AS printers_total
         FROM kiosks k
         LEFT JOIN organizations o ON o.id = k.organization_id
        ${scoped ? 'WHERE k.organization_id = $1' : ''}
        ORDER BY k.kiosk_id`,
      scoped ? [organizationId] : []
    );

    return result.rows.map((r) => ({
      id: r.id,
      kioskId: r.kiosk_id,
      name: r.name,
      location: r.location,
      status: r.status,
      organizationId: r.organization_id,
      organizationName: r.organization_name,
      printersOnline: parseInt(r.printers_online, 10) || 0,
      printersTotal: parseInt(r.printers_total, 10) || 0,
    }));
  }
}

export const organizationService = new OrganizationService();
