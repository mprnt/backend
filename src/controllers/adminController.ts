import { Request, Response } from 'express';
import { ParamsDictionary } from 'express-serve-static-core';
import { adminAuthService } from '../services/adminAuthService';
import { adminUserService } from '../services/adminUserService';
import { organizationService } from '../services/organizationService';
import { dashboardService } from '../services/dashboardService';
import { auditService } from '../services/auditService';
import { pricingService } from '../services/pricingService';
import type { PayoutInput } from '../services/payoutDetails';
import { platformService } from '../services/platformService';
import { fleetService } from '../services/fleetService';
import { printerAuthService } from '../services/printerAuthService';
import { queueService } from '../services/queueService';
import { db, QueryResultRow } from '../config/database';
import { AppError } from '../utils/errors';
import { ReportPeriod, ROLE_PERMISSIONS, PERMISSIONS } from '../types/admin';
import logger from '../utils/logger';
import { BusinessModelId } from '../types/businessModels';

type RequestWithBody<Body> = Request<ParamsDictionary, unknown, Body>;
type LoginBody = { email: string; password: string };
type RefreshBody = { refreshToken: string };
type MfaVerifyBody = { mfaToken: string; code: string };
type MfaConfirmBody = { code: string };
type ChangePasswordBody = { currentPassword: string; newPassword: string };
type CreateAdminBody = Omit<Parameters<typeof adminUserService.create>[0], 'createdBy'>;
type PermissionOverrideBody = Pick<
  Parameters<typeof adminUserService.setPermissionOverride>[0],
  'permission' | 'effect'
>;
type EnrollPrinterBody = {
  printerId: string;
  kioskId: string;
  name: string;
  capabilities: Parameters<typeof fleetService.enrollPrinter>[0]['capabilities'];
  isStation?: boolean;
  stationName?: string | null;
};
type CreatePriceListBody = {
  organizationId?: string | null;
  kioskId?: string | null;
  bwPerPage: number;
  colorPerPage: number;
  minCharge?: number;
  effectiveFrom?: string;
};
type OwnPricingBody = { bwPerPage: number; colorPerPage: number };
type OwnContactBody = { contactEmail?: string | null; contactPhone?: string | null };
type PayoutBody = PayoutInput;

interface OrganizationIdRow extends QueryResultRow {
  organization_id: string | null;
}

interface PriceListRow extends QueryResultRow {
  id: string;
  organization_id: string | null;
  organization_name: string | null;
  kiosk_id: string | null;
  kiosk_code: string | null;
  bw_per_page: string | number;
  color_per_page: string | number;
  min_charge: string | number;
  effective_from: Date;
  created_at: Date;
  /** Who published the rate: MPRNT for the platform default, or the shop itself. */
  created_by_scope: 'platform' | 'shop' | null;
}

interface PriceListIdRow extends QueryResultRow {
  id: string;
}

/** Shared parsing of the report filters, after Joi has validated them. */
function reportFilters(req: Request) {
  const q = req.query as Record<string, string | undefined>;
  return {
    organizationId: req.tenantId ?? null,
    kioskId: q.kioskId,
    printerId: q.printerId,
    period: (q.period as ReportPeriod) || 'month',
    from: q.from,
    to: q.to,
  };
}

class AdminController {
  // -------------------------------------------------------------------------
  // Authentication
  // -------------------------------------------------------------------------

  async login(req: RequestWithBody<LoginBody>, res: Response): Promise<void> {
    const { email, password } = req.body;

    const outcome = await adminAuthService.login({
      email,
      password,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    if (outcome.kind === 'mfa_required') {
      // Password accepted; the TOTP code is still needed. No tokens yet.
      res.json({ status: 'success', data: { mfaRequired: true, mfaToken: outcome.mfaToken } });
      return;
    }

    const { tokens, principal, mustChangePassword } = outcome;

    await auditService.record({
      actorId: principal.id,
      actorScope: principal.isSuperAdmin ? 'platform' : 'shop',
      organizationId: principal.organizationId,
      action: 'admin.login',
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    res.json({
      status: 'success',
      data: {
        ...tokens,
        mustChangePassword,
        mfaSetupRequired: principal.mfaSetupRequired === true,
        user: {
          id: principal.id,
          email: principal.email,
          role: principal.role,
          organizationId: principal.organizationId,
          permissions: principal.permissions,
        },
      },
    });
  }

  /** Second sign-in step for an enrolled super admin: mfaToken + TOTP or recovery code. */
  async verifyMfa(req: RequestWithBody<MfaVerifyBody>, res: Response): Promise<void> {
    const { tokens, principal, mustChangePassword } = await adminAuthService.completeMfaSignIn({
      mfaToken: req.body.mfaToken,
      code: req.body.code,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    await auditService.record({
      actorId: principal.id,
      actorScope: 'platform',
      organizationId: principal.organizationId,
      action: 'admin.login',
      details: { mfa: true },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    res.json({
      status: 'success',
      data: {
        ...tokens,
        mustChangePassword,
        mfaSetupRequired: false,
        user: {
          id: principal.id,
          email: principal.email,
          role: principal.role,
          organizationId: principal.organizationId,
          permissions: principal.permissions,
        },
      },
    });
  }

  async beginMfaSetup(req: Request, res: Response): Promise<void> {
    const setup = await adminAuthService.beginMfaSetup(req.admin!.id);
    res.json({ status: 'success', data: setup });
  }

  async confirmMfaSetup(req: RequestWithBody<MfaConfirmBody>, res: Response): Promise<void> {
    const recoveryCodes = await adminAuthService.confirmMfaSetup(req.admin!.id, req.body.code);
    await auditService.fromRequest(req, 'admin.mfa_enabled');
    // Shown once. Losing them is recoverable only by an operator.
    res.json({ status: 'success', data: { recoveryCodes } });
  }

  async refresh(req: RequestWithBody<RefreshBody>, res: Response): Promise<void> {
    const tokens = await adminAuthService.refresh(
      req.body.refreshToken,
      req.ip,
      req.headers['user-agent']
    );

    res.json({ status: 'success', data: tokens });
  }

  async logout(req: RequestWithBody<RefreshBody>, res: Response): Promise<void> {
    await adminAuthService.logout(req.body.refreshToken);
    await auditService.fromRequest(req, 'admin.logout');
    res.json({ status: 'success', message: 'Signed out' });
  }

  /** The signed-in admin's own profile, used to bootstrap the dashboard UI. */
  async me(req: Request, res: Response): Promise<void> {
    const admin = req.admin!;

    let organization = null;
    if (admin.organizationId) {
      const org = await organizationService.getById(admin.organizationId);
      organization = { id: org.id, name: org.name, timezone: org.timezone, status: org.status };
    }

    res.json({
      status: 'success',
      data: {
        id: admin.id,
        email: admin.email,
        role: admin.role,
        isSuperAdmin: admin.isSuperAdmin,
        permissions: admin.permissions,
        mfaSetupRequired: admin.mfaSetupRequired === true,
        organization,
      },
    });
  }

  /**
   * The caller's own shop: profile, when they joined, lifetime figures.
   *
   * Reads nothing from the request. The shop is the caller's own organization
   * and cannot be varied, which is what makes this endpoint safe to expose to
   * shop staff. A super admin has no shop, so there is nothing to return.
   */
  async getShop(req: Request, res: Response): Promise<void> {
    const organizationId = req.admin!.organizationId;
    if (!organizationId) {
      throw new AppError('This account is not attached to a shop', 404);
    }

    const shop = await organizationService.getOwnProfile(organizationId);
    res.json({ status: 'success', data: shop });
  }

  /**
   * The shop the caller belongs to, for the write endpoints below. As with getShop, the
   * shop comes from the session and never from the request, so a shop cannot write to
   * another one. A super admin has no shop and is refused here.
   */
  private ownShopId(req: Request): string {
    const organizationId = req.admin!.organizationId;
    if (!organizationId || req.admin!.role === 'super_admin') {
      throw new AppError('This account is not attached to a shop', 404);
    }
    return organizationId;
  }

  /** Shop owner: the shop's own contact email and phone. An empty field is cleared. */
  async updateOwnContact(req: RequestWithBody<OwnContactBody>, res: Response): Promise<void> {
    const organizationId = this.ownShopId(req);
    const body = {
      contactEmail: req.body.contactEmail === '' ? null : req.body.contactEmail,
      contactPhone: req.body.contactPhone === '' ? null : req.body.contactPhone,
    };
    await organizationService.update(organizationId, body, 'shop');

    await auditService.fromRequest(req, 'shop.contact_updated', {
      resourceType: 'organization',
      resourceId: organizationId,
      organizationId,
      details: { fields: Object.keys(req.body) },
    });

    const shop = await organizationService.getOwnProfile(organizationId);
    res.json({ status: 'success', data: shop });
  }

  /**
   * Shop owner: connect the shop's own Razorpay account. Only the key id is echoed back;
   * the secret is stored encrypted and never returned.
   */
  async updateOwnRazorpayKeys(
    req: RequestWithBody<{ keyId: string; keySecret: string }>,
    res: Response
  ): Promise<void> {
    const organizationId = this.ownShopId(req);
    await organizationService.setRazorpayKeys(organizationId, {
      keyId: req.body.keyId,
      keySecret: req.body.keySecret,
    });

    await auditService.fromRequest(req, 'shop.razorpay_keys_updated', {
      resourceType: 'organization',
      resourceId: organizationId,
      organizationId,
      details: { keyId: req.body.keyId },
    });

    const shop = await organizationService.getOwnProfile(organizationId);
    res.json({ status: 'success', data: shop });
  }

  /**
   * Shop owner: the shop's own bank and UPI details. The audit entry names the fields
   * changed, never their values.
   */
  async updateOwnPayout(req: RequestWithBody<PayoutBody>, res: Response): Promise<void> {
    const organizationId = this.ownShopId(req);
    await organizationService.updatePayout(organizationId, req.body, 'shop');

    await auditService.fromRequest(req, 'shop.payout_updated', {
      resourceType: 'organization',
      resourceId: organizationId,
      organizationId,
      details: { fields: Object.keys(req.body) },
    });

    const shop = await organizationService.getOwnProfile(organizationId);
    res.json({ status: 'success', data: shop });
  }

  /**
   * Shop owner or manager: publish the shop's own black-and-white and colour rate. A new
   * row supersedes the old one from now, as every rate change does, so quotes already
   * shown cannot move. The minimum charge carries over from the rate in force.
   */
  async setOwnPricing(req: RequestWithBody<OwnPricingBody>, res: Response): Promise<void> {
    const organizationId = this.ownShopId(req);
    const { bwPerPage, colorPerPage } = req.body;

    const current = await db.query<{ min_charge: string }>(
      `SELECT min_charge FROM price_lists
        WHERE kiosk_id IS NULL AND (organization_id = $1 OR organization_id IS NULL)
        ORDER BY (organization_id IS NULL), effective_from DESC
        LIMIT 1`,
      [organizationId]
    );
    const minCharge = current.rows[0] ? Number(current.rows[0].min_charge) : 0;

    const result = await db.query<PriceListIdRow>(
      `INSERT INTO price_lists (
         organization_id, kiosk_id, bw_per_page, color_per_page, min_charge,
         effective_from, created_by
       ) VALUES ($1, NULL, $2, $3, $4, NOW(), $5)
       RETURNING *`,
      [organizationId, bwPerPage, colorPerPage, minCharge, req.admin!.id]
    );

    await auditService.fromRequest(req, 'shop.pricing_published', {
      resourceType: 'price_list',
      resourceId: result.rows[0].id,
      organizationId,
      details: { bwPerPage, colorPerPage },
    });

    res.status(201).json({ status: 'success', data: result.rows[0] });
  }

  async changePassword(req: RequestWithBody<ChangePasswordBody>, res: Response): Promise<void> {
    const { currentPassword, newPassword } = req.body;

    await adminAuthService.changePassword(req.admin!.id, currentPassword, newPassword);
    await auditService.fromRequest(req, 'admin.password_changed');

    res.json({
      status: 'success',
      message: 'Password changed. Please sign in again.',
    });
  }

  // -------------------------------------------------------------------------
  // Organizations (super admin)
  // -------------------------------------------------------------------------

  async createOrganization(
    req: RequestWithBody<Parameters<typeof organizationService.create>[0]>,
    res: Response
  ): Promise<void> {
    const org = await organizationService.create(req.body);

    await auditService.fromRequest(req, 'organization.created', {
      resourceType: 'organization',
      resourceId: org.id,
      organizationId: org.id,
      // The model is a commercial term, so it belongs in the record of how
      // this partner was set up, not only in later change entries.
      details: { name: org.name, businessModel: org.businessModel },
    });

    res.status(201).json({ status: 'success', data: org });
  }

  async listOrganizations(req: Request, res: Response): Promise<void> {
    const orgs = await organizationService.list({
      status: req.query.status as 'active' | 'suspended' | undefined,
      search: req.query.search as string | undefined,
      businessModel: req.query.businessModel as BusinessModelId | 'none' | undefined,
    });

    res.json({ status: 'success', data: { count: orgs.length, organizations: orgs } });
  }

  async getOrganization(req: Request, res: Response): Promise<void> {
    const org = await organizationService.getById(req.params.id);
    res.json({ status: 'success', data: org });
  }

  async updateOrganization(
    req: RequestWithBody<Parameters<typeof organizationService.update>[1]>,
    res: Response
  ): Promise<void> {
    // Read first: a model change is a commercial decision, and the audit entry
    // is only useful if it says what the model changed *from*.
    const before = await organizationService.getById(req.params.id);
    const org = await organizationService.update(req.params.id, req.body);

    await auditService.fromRequest(req, 'organization.updated', {
      resourceType: 'organization',
      resourceId: org.id,
      organizationId: org.id,
      details: req.body,
    });

    if (
      before.paymentMode !== org.paymentMode ||
      before.paymentModeUntil !== org.paymentModeUntil
    ) {
      await auditService.fromRequest(req, 'organization.payment_mode_changed', {
        resourceType: 'organization',
        resourceId: org.id,
        organizationId: org.id,
        details: {
          from: before.paymentMode,
          to: org.paymentMode,
          paymentModeUntil: org.paymentModeUntil,
        },
      });
    }

    if (before.businessModel !== org.businessModel) {
      await auditService.fromRequest(req, 'organization.model_changed', {
        resourceType: 'organization',
        resourceId: org.id,
        organizationId: org.id,
        details: { from: before.businessModel, to: org.businessModel },
      });
    }

    res.json({ status: 'success', data: org });
  }

  async setOrganizationStatus(
    req: RequestWithBody<{ status: Parameters<typeof organizationService.setStatus>[1] }>,
    res: Response
  ): Promise<void> {
    const org = await organizationService.setStatus(req.params.id, req.body.status);

    await auditService.fromRequest(req, `organization.${req.body.status}`, {
      resourceType: 'organization',
      resourceId: org.id,
      organizationId: org.id,
    });

    res.json({ status: 'success', data: org });
  }

  async deleteOrganization(req: Request, res: Response): Promise<void> {
    await organizationService.softDelete(req.params.id);

    await auditService.fromRequest(req, 'organization.deleted', {
      resourceType: 'organization',
      resourceId: req.params.id,
      organizationId: req.params.id,
    });

    res.json({ status: 'success', message: 'Organization deleted' });
  }

  async assignKiosk(req: RequestWithBody<{ kioskId: string }>, res: Response): Promise<void> {
    await organizationService.assignKiosk(req.body.kioskId, req.params.id);

    await auditService.fromRequest(req, 'kiosk.assigned', {
      resourceType: 'kiosk',
      resourceId: req.body.kioskId,
      organizationId: req.params.id,
    });

    res.json({ status: 'success', message: 'Kiosk assigned' });
  }

  async listKiosks(req: Request, res: Response): Promise<void> {
    const kiosks = await organizationService.listKiosks(req.tenantId ?? null);
    res.json({ status: 'success', data: { count: kiosks.length, kiosks } });
  }

  // -------------------------------------------------------------------------
  // Admin users
  // -------------------------------------------------------------------------

  async createAdmin(req: RequestWithBody<CreateAdminBody>, res: Response): Promise<void> {
    const { user, temporaryPassword } = await adminUserService.create({
      ...req.body,
      createdBy: req.admin!.id,
    });

    await auditService.fromRequest(req, 'admin_user.created', {
      resourceType: 'admin_user',
      resourceId: user.id,
      organizationId: user.organizationId,
      // The password itself is never logged.
      details: { email: user.email, role: user.role },
    });

    res.status(201).json({
      status: 'success',
      message: 'Admin created. Share this password securely — it will not be shown again.',
      data: { user, temporaryPassword },
    });
  }

  async listAdmins(req: Request, res: Response): Promise<void> {
    const users = await adminUserService.list({
      organizationId: req.tenantId ?? null,
      includeDeleted: req.query.includeDeleted === 'true',
    });

    res.json({ status: 'success', data: { count: users.length, users } });
  }

  async getAdmin(req: Request, res: Response): Promise<void> {
    const user = await adminUserService.getById(req.params.id, req.tenantId ?? null);
    res.json({ status: 'success', data: user });
  }

  async updateAdmin(
    req: RequestWithBody<Parameters<typeof adminUserService.update>[2]>,
    res: Response
  ): Promise<void> {
    await adminUserService.assertCanManage(
      req.admin!,
      req.params.id,
      req.tenantId ?? null,
      req.body.role
    );
    const user = await adminUserService.update(req.params.id, req.tenantId ?? null, req.body);

    await auditService.fromRequest(req, 'admin_user.updated', {
      resourceType: 'admin_user',
      resourceId: user.id,
      organizationId: user.organizationId,
      details: req.body,
    });

    res.json({ status: 'success', data: user });
  }

  async deleteAdmin(req: Request, res: Response): Promise<void> {
    await adminUserService.assertCanManage(req.admin!, req.params.id, req.tenantId ?? null);
    await adminUserService.softDelete(req.params.id, req.tenantId ?? null, req.admin!.id);

    await auditService.fromRequest(req, 'admin_user.deleted', {
      resourceType: 'admin_user',
      resourceId: req.params.id,
    });

    res.json({ status: 'success', message: 'Admin removed' });
  }

  async resetAdminPassword(req: Request, res: Response): Promise<void> {
    await adminUserService.assertCanManage(req.admin!, req.params.id, req.tenantId ?? null);
    const temporaryPassword = await adminUserService.resetPassword(
      req.params.id,
      req.tenantId ?? null
    );

    await auditService.fromRequest(req, 'admin_user.password_reset', {
      resourceType: 'admin_user',
      resourceId: req.params.id,
    });

    res.json({
      status: 'success',
      message: 'Password reset. Share it securely — it will not be shown again.',
      data: { temporaryPassword },
    });
  }

  async unlockAdmin(req: Request, res: Response): Promise<void> {
    await adminUserService.assertCanManage(req.admin!, req.params.id, req.tenantId ?? null);
    await adminUserService.unlock(req.params.id, req.tenantId ?? null);
    await auditService.fromRequest(req, 'admin_user.unlocked', {
      resourceType: 'admin_user',
      resourceId: req.params.id,
    });
    res.json({ status: 'success', message: 'Account unlocked' });
  }

  async getAdminPermissions(req: Request, res: Response): Promise<void> {
    const data = await adminUserService.getPermissions(req.params.id, req.tenantId ?? null);
    res.json({ status: 'success', data });
  }

  async setAdminPermission(
    req: RequestWithBody<PermissionOverrideBody>,
    res: Response
  ): Promise<void> {
    await adminUserService.assertCanManage(req.admin!, req.params.id, req.tenantId ?? null);
    await adminUserService.setPermissionOverride({
      adminUserId: req.params.id,
      organizationId: req.tenantId ?? null,
      permission: req.body.permission,
      effect: req.body.effect,
      grantedBy: req.admin!.id,
    });

    await auditService.fromRequest(req, 'admin_user.permission_changed', {
      resourceType: 'admin_user',
      resourceId: req.params.id,
      details: { permission: req.body.permission, effect: req.body.effect },
    });

    const data = await adminUserService.getPermissions(req.params.id, req.tenantId ?? null);
    res.json({ status: 'success', data });
  }

  /** The permission catalogue, so the UI can render a grid without hardcoding. */
  listPermissionCatalogue(_req: Request, res: Response): Promise<void> {
    res.json({
      status: 'success',
      data: {
        permissions: Object.values(PERMISSIONS),
        roles: Object.entries(ROLE_PERMISSIONS).map(([role, perms]) => ({
          role,
          permissions: perms,
        })),
      },
    });
    return Promise.resolve();
  }

  // -------------------------------------------------------------------------
  // Reports
  // -------------------------------------------------------------------------

  async getSummary(req: Request, res: Response): Promise<void> {
    const f = reportFilters(req);
    const range = await dashboardService.resolveRange(f.organizationId, f.period, f.from, f.to);

    const summary = await dashboardService.getSummary({ ...f, ...range });

    // Period-over-period only makes sense for a named period. An explicit
    // from/to range has no natural "previous", and a QR point or printer
    // filter is a drill-down rather than a trend view.
    const comparison =
      !f.from && !f.to && !f.kioskId && !f.printerId
        ? await platformService.getComparison(f.organizationId, f.period)
        : null;

    res.json({ status: 'success', data: { range, summary, comparison } });
  }

  /** Super admin: every shop side by side for the period. */
  /** Super admin: connect a shop's Razorpay account on its behalf. Secret never echoed. */
  async updateOrganizationRazorpayKeys(
    req: RequestWithBody<{ keyId: string; keySecret: string }>,
    res: Response
  ): Promise<void> {
    const org = await organizationService.setRazorpayKeys(req.params.id, {
      keyId: req.body.keyId,
      keySecret: req.body.keySecret,
    });

    await auditService.fromRequest(req, 'organization.razorpay_keys_updated', {
      resourceType: 'organization',
      resourceId: org.id,
      organizationId: org.id,
      details: { keyId: req.body.keyId },
    });

    res.json({ status: 'success', data: org });
  }

  /**
   * Super admin: set a shop's bank and UPI details on its behalf. Recorded as 'platform',
   * so the shop's own view can show that MPRNT entered them. The audit entry names the
   * fields changed, never their values.
   */
  async updateOrganizationPayout(req: RequestWithBody<PayoutBody>, res: Response): Promise<void> {
    const org = await organizationService.updatePayout(req.params.id, req.body, 'platform');

    await auditService.fromRequest(req, 'organization.payout_updated', {
      resourceType: 'organization',
      resourceId: org.id,
      organizationId: org.id,
      details: { fields: Object.keys(req.body) },
    });

    res.json({ status: 'success', data: org });
  }

  async getOrganizationComparison(req: Request, res: Response): Promise<void> {
    const period = ((req.query.period as string) || 'month') as ReportPeriod;
    const data = await platformService.getOrganizationComparison(period);
    res.json({ status: 'success', data });
  }

  /** Super admin: live queue depth across every shop. */
  async getQueueStatus(_req: Request, res: Response): Promise<void> {
    const queue = await queueService.getQueueStatus();
    res.json({ status: 'success', data: { queue, timestamp: new Date().toISOString() } });
  }

  // -------------------------------------------------------------------------
  // Kiosks
  // -------------------------------------------------------------------------

  async createKiosk(
    req: RequestWithBody<Parameters<typeof fleetService.createKiosk>[0]>,
    res: Response
  ): Promise<void> {
    const kiosk = await fleetService.createKiosk(req.body);

    await auditService.fromRequest(req, 'kiosk.created', {
      resourceType: 'kiosk',
      resourceId: kiosk.id,
      organizationId: req.body.organizationId,
      details: { kioskCode: kiosk.kioskId, name: req.body.name },
    });

    res.status(201).json({ status: 'success', data: kiosk });
  }

  async updateKiosk(
    req: RequestWithBody<Parameters<typeof fleetService.updateKiosk>[2]>,
    res: Response
  ): Promise<void> {
    // Super admin (tenantId null) may edit any kiosk; shop staff only their own.
    const scope = req.admin!.isSuperAdmin ? null : req.admin!.organizationId;
    const kiosk = await fleetService.updateKiosk(req.params.id, scope, req.body);

    await auditService.fromRequest(req, 'kiosk.updated', {
      resourceType: 'kiosk',
      resourceId: kiosk.id,
      organizationId: kiosk.organizationId,
      details: req.body,
    });

    res.json({ status: 'success', data: kiosk });
  }

  // -------------------------------------------------------------------------
  // Printers
  // -------------------------------------------------------------------------

  /** Super admin: enroll a printer and show its key once. */
  async enrollPrinter(req: RequestWithBody<EnrollPrinterBody>, res: Response): Promise<void> {
    const issued = await fleetService.enrollPrinter({
      printerId: req.body.printerId,
      kioskUuid: req.body.kioskId,
      name: req.body.name,
      capabilities: req.body.capabilities,
      isStation: req.body.isStation,
      stationName: req.body.stationName,
      enrolledByDevice: false,
    });

    await auditService.fromRequest(req, 'printer.enrolled', {
      resourceType: 'printer',
      organizationId: issued.organizationId,
      // The key itself is never logged; the prefix identifies it.
      details: { printerId: issued.printerId, keyPrefix: issued.prefix, via: 'dashboard' },
    });

    res.status(201).json({
      status: 'success',
      message: 'Printer enrolled. Copy the key now — it will not be shown again.',
      data: {
        printerId: issued.printerId,
        apiKey: issued.apiKey,
        keyPrefix: issued.prefix,
        issuedAt: issued.issuedAt,
      },
    });
  }

  /** Super admin: replace a printer's key. The old key stops working immediately. */
  async updatePrinter(
    req: RequestWithBody<Parameters<typeof fleetService.updatePrinter>[2]>,
    res: Response
  ): Promise<void> {
    // Whether a printer is an MPrnt station is a commercial fact about who
    // supplied the hardware, so only the platform may set it. A shop with
    // printers:manage can still rename its own printer.
    const touchesStation = req.body.isStation !== undefined || req.body.stationName !== undefined;
    if (touchesStation && !req.admin!.isSuperAdmin) {
      throw new AppError('Only MPrnt can change whether a printer is a station', 403);
    }

    const printer = await fleetService.updatePrinter(req.params.printerId, req.tenantId ?? null, {
      name: req.body.name,
      isStation: req.body.isStation,
      stationName: req.body.stationName === '' ? null : req.body.stationName,
    });

    await auditService.fromRequest(req, 'printer.updated', {
      resourceType: 'printer',
      resourceId: printer.printerId,
      organizationId: printer.organizationId,
      details: req.body,
    });

    res.json({ status: 'success', data: printer });
  }

  async rotatePrinterKey(req: Request, res: Response): Promise<void> {
    const { printerId } = req.params;
    const organizationId = await fleetService.printerOrganization(printerId, null);

    const issued = await printerAuthService.rotateApiKey(printerId);
    if (!issued) throw new AppError('Printer not found', 404);

    await auditService.fromRequest(req, 'printer.key_rotated', {
      resourceType: 'printer',
      organizationId,
      details: { printerId, keyPrefix: issued.prefix },
    });

    res.json({
      status: 'success',
      message: 'Key rotated. The previous key no longer works.',
      data: {
        printerId: issued.printerId,
        apiKey: issued.apiKey,
        keyPrefix: issued.prefix,
        issuedAt: issued.issuedAt,
      },
    });
  }

  /**
   * Cut a printer off. Available to shop owners for their own printers as an
   * emergency lever — a stolen Pi should not be able to keep pulling customers'
   * documents while they wait for the platform to respond.
   */
  async revokePrinterKey(req: Request, res: Response): Promise<void> {
    const { printerId } = req.params;
    const scope = req.admin!.isSuperAdmin ? null : req.admin!.organizationId;
    const organizationId = await fleetService.printerOrganization(printerId, scope);

    const revoked = await printerAuthService.revoke(printerId);
    if (!revoked) throw new AppError('Printer is already revoked', 409);

    await auditService.fromRequest(req, 'printer.key_revoked', {
      resourceType: 'printer',
      organizationId,
      details: { printerId },
    });

    res.json({ status: 'success', message: 'Printer revoked', data: { printerId } });
  }

  async getTimeSeries(req: Request, res: Response): Promise<void> {
    const f = reportFilters(req);
    const range = await dashboardService.resolveRange(f.organizationId, f.period, f.from, f.to);

    const bucket =
      (req.query.bucket as ReportPeriod) ||
      // A sensible default bucket for the chosen window.
      ({ day: 'day', week: 'day', month: 'day', year: 'month' }[f.period] as ReportPeriod);

    const series = await dashboardService.getTimeSeries({ ...f, ...range }, bucket);

    res.json({ status: 'success', data: { range, bucket, series } });
  }

  async getKioskBreakdown(req: Request, res: Response): Promise<void> {
    const f = reportFilters(req);
    const range = await dashboardService.resolveRange(f.organizationId, f.period, f.from, f.to);

    const kiosks = await dashboardService.getKioskBreakdown({ ...f, ...range });

    res.json({ status: 'success', data: { range, kiosks } });
  }

  async listSessions(req: Request, res: Response): Promise<void> {
    const f = reportFilters(req);
    const range = await dashboardService.resolveRange(f.organizationId, f.period, f.from, f.to);

    const { rows, total, totals } = await dashboardService.listSessions({
      ...f,
      ...range,
      status: req.query.status as string | undefined,
      method: req.query.method as string | undefined,
      limit: Number(req.query.limit) || 50,
      offset: Number(req.query.offset) || 0,
    });

    res.json({
      status: 'success',
      data: {
        range,
        total,
        totals,
        limit: Number(req.query.limit) || 50,
        offset: Number(req.query.offset) || 0,
        sessions: rows,
      },
    });
  }

  async exportSessions(req: Request, res: Response): Promise<void> {
    const f = reportFilters(req);
    const range = await dashboardService.resolveRange(f.organizationId, f.period, f.from, f.to);

    const csv = await dashboardService.exportSessionsCsv({ ...f, ...range });

    await auditService.fromRequest(req, 'report.exported', {
      details: { from: range.from, to: range.to },
    });

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="mprnt-sessions-${range.from}-to-${range.to}.csv"`
    );
    res.send(csv);
  }

  async getPrinterHealth(req: Request, res: Response): Promise<void> {
    const printers = await dashboardService.getPrinterHealth(req.tenantId ?? null);
    res.json({ status: 'success', data: { count: printers.length, printers } });
  }

  async getAttentionQueue(req: Request, res: Response): Promise<void> {
    const jobs = await dashboardService.getAttentionQueue(req.tenantId ?? null);
    res.json({ status: 'success', data: { count: jobs.length, jobs } });
  }

  async listAudit(req: Request, res: Response): Promise<void> {
    const q = req.query as Record<string, string | undefined>;

    // Scope enforcement lives in auditService.list, driven by the principal.
    // A shop admin's organizationId / actorScope parameters are ignored there.
    const { rows, total } = await auditService.list({
      viewer: req.admin!,
      organizationId: req.tenantId ?? null,
      actorScope: q.actorScope as 'platform' | 'shop' | undefined,
      category: (q.category as 'all' | 'security') || 'all',
      action: q.action,
      from: q.from,
      to: q.to,
      limit: Number(q.limit) || 50,
      offset: Number(q.offset) || 0,
    });

    res.json({ status: 'success', data: { total, entries: rows } });
  }

  async listAuditActions(req: Request, res: Response): Promise<void> {
    const actions = await auditService.listActions(req.admin!);
    res.json({ status: 'success', data: { actions } });
  }

  // -------------------------------------------------------------------------
  // Pricing
  // -------------------------------------------------------------------------

  /** Rates in force. A shop sees what applies to it; the platform sees any scope. */
  async getPricing(req: Request, res: Response): Promise<void> {
    const kioskId = req.query.kioskId as string | undefined;

    // kioskId arrives from the query string. Without this check a shop admin
    // could pass another shop's kiosk and read its negotiated rates.
    if (kioskId && req.tenantId) {
      const owned = await db.query<OrganizationIdRow>(
        `SELECT organization_id FROM kiosks WHERE id = $1 AND organization_id = $2`,
        [kioskId, req.tenantId]
      );
      if (owned.rows.length === 0) {
        throw new AppError('Kiosk not found', 404);
      }
    }

    // With no QR point named, a shop sees its own standard rate; the platform sees the default.
    const info = await pricingService.getPricingInfo(
      kioskId,
      kioskId ? undefined : (req.tenantId ?? undefined)
    );

    res.json({ status: 'success', data: info });
  }

  async listPriceLists(req: Request, res: Response): Promise<void> {
    const scoped = req.tenantId !== null && req.tenantId !== undefined;

    const result = await db.query<PriceListRow>(
      `SELECT pl.*, o.name AS organization_name, k.kiosk_id AS kiosk_code,
              CASE WHEN au.role = 'super_admin' THEN 'platform'
                   WHEN au.id IS NOT NULL THEN 'shop'
                   ELSE NULL END AS created_by_scope
         FROM price_lists pl
         LEFT JOIN organizations o ON o.id = pl.organization_id
         LEFT JOIN kiosks k        ON k.id = pl.kiosk_id
         LEFT JOIN admin_users au  ON au.id = pl.created_by
        ${scoped ? 'WHERE pl.organization_id = $1 OR pl.organization_id IS NULL' : ''}
        ORDER BY pl.effective_from DESC
        LIMIT 200`,
      scoped ? [req.tenantId] : []
    );

    res.json({
      status: 'success',
      data: {
        priceLists: result.rows.map((r) => ({
          id: r.id,
          scope: r.kiosk_id ? 'kiosk' : r.organization_id ? 'organization' : 'platform',
          organizationId: r.organization_id,
          organizationName: r.organization_name,
          kioskId: r.kiosk_id,
          kioskCode: r.kiosk_code,
          bwPerPage: Number(r.bw_per_page),
          colorPerPage: Number(r.color_per_page),
          minCharge: Number(r.min_charge),
          effectiveFrom: r.effective_from,
          createdAt: r.created_at,
          createdBy: r.created_by_scope,
        })),
      },
    });
  }

  /**
   * Publish new rates. Prices are never edited in place — a new row supersedes
   * the old one from `effectiveFrom`, so quotes already given stay valid and
   * historical reporting keeps matching what customers actually paid.
   */
  async createPriceList(req: RequestWithBody<CreatePriceListBody>, res: Response): Promise<void> {
    // A shop sets its own rates (PUT /shop/pricing). This route is the platform's default
    // only: a rate for a shop or a QR point must not be set from here.
    if (req.body.organizationId || req.body.kioskId) {
      throw new AppError(
        'Shop and QR point rates are set by the shop. This route only sets the platform default.',
        400,
        'SHOP_SETS_ITS_OWN_PRICES'
      );
    }

    const { organizationId, kioskId, bwPerPage, colorPerPage, minCharge, effectiveFrom } = req.body;

    if (kioskId) {
      const kiosk = await db.query<OrganizationIdRow>(
        `SELECT organization_id FROM kiosks WHERE id = $1`,
        [kioskId]
      );
      if (kiosk.rows.length === 0) {
        throw new AppError('Kiosk not found', 404);
      }
      if (kiosk.rows[0].organization_id !== organizationId) {
        throw new AppError('That kiosk does not belong to the given organization', 400);
      }
    }

    const result = await db.query<PriceListIdRow>(
      `INSERT INTO price_lists (
         organization_id, kiosk_id, bw_per_page, color_per_page, min_charge,
         effective_from, created_by
       ) VALUES ($1, $2, $3, $4, $5, COALESCE($6::timestamp, NOW()), $7)
       RETURNING *`,
      [
        organizationId ?? null,
        kioskId ?? null,
        bwPerPage,
        colorPerPage,
        minCharge ?? 0,
        effectiveFrom ?? null,
        req.admin!.id,
      ]
    );

    await auditService.fromRequest(req, 'pricing.published', {
      resourceType: 'price_list',
      resourceId: result.rows[0].id,
      organizationId: organizationId ?? null,
      details: { bwPerPage, colorPerPage, minCharge, kioskId },
    });

    logger.info('Price list published', {
      id: result.rows[0].id,
      by: req.admin!.id,
      bwPerPage,
      colorPerPage,
    });

    res.status(201).json({ status: 'success', data: result.rows[0] });
  }
}

export const adminController = new AdminController();
