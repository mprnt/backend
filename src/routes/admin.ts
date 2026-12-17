import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { adminController as c } from '../controllers/adminController';
import { validate } from '../middleware/validate';
import {
  authenticateAdmin,
  requirePasswordChanged,
  requireMfaEnrolled,
  requirePermission,
  requireSuperAdmin,
  resolveTenant,
  requireTenant,
} from '../middleware/adminAuth';
import { asyncHandler } from '../utils/asyncHandler';
import { leadController } from '../controllers/leadController';
import { shopOperationsController as shopOps } from '../controllers/shopOperationsController';
import { platformShopsController } from '../controllers/platformShopsController';
import { subscriptionController } from '../controllers/subscriptionController';
import { requireActiveSubscription } from '../middleware/subscriptionGate';
import {
  erasePrinterSchema,
  eraseShopSchema,
  printerRefParamSchema,
  shopIdParamSchema,
} from '../validators/platformShopValidator';
import { platformPrintersController } from '../controllers/platformPrintersController';
import {
  printerIdParamSchema,
  priceGridQuerySchema,
  setLoadoutsSchema,
  setPriceGridSchema,
} from '../validators/shopOperationsValidator';
import { refundController } from '../controllers/refundController';
import { cashApprovalController } from '../controllers/cashApprovalController';
import { physicalOutcomeController } from '../controllers/physicalOutcomeController';
import { jobIdParamSchema } from '../validators/queueValidator';
import { operatorOutcomeSchema } from '../validators/physicalOutcomeValidator';
import { revenueSplitController } from '../controllers/revenueSplitController';
import { billingController } from '../controllers/billingController';
import { onboardingController } from '../controllers/onboardingController';
import { uploadDocument } from '../middleware/uploadDocument';
import {
  draftParamSchema,
  draftDocumentParamSchema,
  draftPatchSchema,
  documentKindSchema,
  partnerDocumentParamSchema,
} from '../validators/onboardingValidator';
import {
  listLeadsSchema,
  refundJobBodySchema,
  refundJobParamsSchema,
} from '../validators/leadValidator';
import env from '../config/environment';
import { PERMISSIONS } from '../types/admin';
import {
  loginSchema,
  refreshSchema,
  changePasswordSchema,
  createOrganizationSchema,
  updateOrganizationSchema,
  updatePrinterSchema,
  listOrganizationsQuerySchema,
  organizationStatusSchema,
  assignKioskSchema,
  createAdminSchema,
  updateAdminSchema,
  permissionOverrideSchema,
  createPriceListSchema,
  shopPricingSchema,
  shopContactSchema,
  cashSettingsSchema,
  cashRejectSchema,
  payoutSchema,
  razorpayKeysSchema,
  reportQuerySchema,
  idParamSchema,
  createKioskSchema,
  updateKioskSchema,
  adminEnrollPrinterSchema,
  printerParamSchema,
  periodQuerySchema,
  auditQuerySchema,
  setRevenueSplitSchema,
  setBillingPlanSchema,
  recordBillingSaleSchema,
  markBillingLiveSchema,
  settleChargeSchema,
  chargeParamSchema,
  mfaVerifySchema,
  mfaConfirmSchema,
} from '../validators/adminValidator';

const router = Router();
const h = asyncHandler;

/**
 * Admin API, backing two dashboards off one surface:
 *
 *  - Super admin (platform scope): organizations, staff, pricing, cross-shop reports.
 *  - Shop admin (single organization): their own sessions, printers and reports.
 *
 * Which one a caller gets is decided entirely by their token. `resolveTenant`
 * pins every request to an organization derived from the principal, so a shop
 * admin cannot widen their scope by editing a query parameter.
 */

/** Credential stuffing protection, keyed by email and IP together. */
const loginRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: env.admin.login_rate_limit_max,
  message: { status: 'error', message: 'Too many sign-in attempts. Try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  keyGenerator: (req) =>
    `${req.ip || 'unknown'}:${String((req.body as { email?: string })?.email || '').toLowerCase()}`,
});

// ---------------------------------------------------------------------------
// Authentication (public)
// ---------------------------------------------------------------------------
router.post('/auth/login', loginRateLimiter, validate(loginSchema), h(c.login.bind(c)));
router.post('/auth/refresh', validate(refreshSchema), h(c.refresh.bind(c)));
router.post('/auth/logout', validate(refreshSchema), h(c.logout.bind(c)));
router.post(
  '/auth/mfa/verify',
  loginRateLimiter,
  validate(mfaVerifySchema),
  h(c.verifyMfa.bind(c))
);

// Everything below requires a valid admin token.
router.use(authenticateAdmin);

router.get('/auth/me', h(c.me.bind(c)));
router.post('/auth/change-password', validate(changePasswordSchema), h(c.changePassword.bind(c)));
// Two-factor enrolment stays open to a super admin who has not enrolled yet.
router.post('/auth/mfa/setup', requireSuperAdmin, h(c.beginMfaSetup.bind(c)));
router.post(
  '/auth/mfa/confirm',
  requireSuperAdmin,
  validate(mfaConfirmSchema),
  h(c.confirmMfaSetup.bind(c))
);

// A temporary password unlocks only the routes above.
router.use(requirePasswordChanged);
// A super admin without two-factor sign-in cannot reach anything below.
router.use(requireMfaEnrolled);

// ---------------------------------------------------------------------------
// Every route below this line is closed to a shop past its grace period.
// Sign-in and the billing screens stay open (see subscriptionGate).
router.use(h(requireActiveSubscription));

// Organizations — platform scope
// ---------------------------------------------------------------------------
router.post(
  '/organizations',
  requireSuperAdmin,
  validate(createOrganizationSchema),
  h(c.createOrganization.bind(c))
);
router.get(
  '/organizations',
  requireSuperAdmin,
  validate(listOrganizationsQuerySchema, 'query'),
  h(c.listOrganizations.bind(c))
);
router.get(
  '/organizations/:id',
  requireSuperAdmin,
  validate(idParamSchema, 'params'),
  h(c.getOrganization.bind(c))
);
router.patch(
  '/organizations/:id',
  requireSuperAdmin,
  validate(idParamSchema, 'params'),
  validate(updateOrganizationSchema),
  h(c.updateOrganization.bind(c))
);
// The platform sets a shop's Razorpay keys, when the shop is on its own account.
router.put(
  '/organizations/:id/razorpay-keys',
  requireSuperAdmin,
  requirePermission(PERMISSIONS.ORGS_WRITE),
  validate(idParamSchema, 'params'),
  validate(razorpayKeysSchema),
  h(c.updateOrganizationRazorpayKeys.bind(c))
);
// The platform sets a shop's bank and UPI on its behalf, when the shop has not.
router.patch(
  '/organizations/:id/payout',
  requireSuperAdmin,
  requirePermission(PERMISSIONS.ORGS_WRITE),
  validate(idParamSchema, 'params'),
  validate(payoutSchema),
  h(c.updateOrganizationPayout.bind(c))
);
router.post(
  '/organizations/:id/status',
  requireSuperAdmin,
  validate(idParamSchema, 'params'),
  validate(organizationStatusSchema),
  h(c.setOrganizationStatus.bind(c))
);
// A partner is not deleted through this route any more. Removing a partner is the
// full erase under /platform/shops/:organizationId/erase, which needs the operator's
// authenticator code and the partner's slug. There is no second, lighter delete.
router.post(
  '/organizations/:id/kiosks',
  requireSuperAdmin,
  validate(idParamSchema, 'params'),
  validate(assignKioskSchema),
  h(c.assignKiosk.bind(c))
);

/** Kiosks the caller may see: their own shop's, or all of them for a super admin. */
router.get(
  '/kiosks',
  resolveTenant,
  requirePermission(PERMISSIONS.PRINTERS_READ),
  h(c.listKiosks.bind(c))
);

// ---------------------------------------------------------------------------
// Admin users
//
// Creation is platform-only: a super admin issues the username and password.
// Shop owners can read their staff and adjust them within their own org.
// ---------------------------------------------------------------------------
router.post('/users', requireSuperAdmin, validate(createAdminSchema), h(c.createAdmin.bind(c)));

router.get(
  '/users',
  resolveTenant,
  requirePermission(PERMISSIONS.STAFF_READ),
  h(c.listAdmins.bind(c))
);
router.get(
  '/users/:id',
  resolveTenant,
  requirePermission(PERMISSIONS.STAFF_READ),
  validate(idParamSchema, 'params'),
  h(c.getAdmin.bind(c))
);
router.patch(
  '/users/:id',
  resolveTenant,
  requirePermission(PERMISSIONS.STAFF_WRITE),
  validate(idParamSchema, 'params'),
  validate(updateAdminSchema),
  h(c.updateAdmin.bind(c))
);
router.delete(
  '/users/:id',
  resolveTenant,
  requirePermission(PERMISSIONS.STAFF_WRITE),
  validate(idParamSchema, 'params'),
  h(c.deleteAdmin.bind(c))
);
router.post(
  '/users/:id/reset-password',
  resolveTenant,
  requirePermission(PERMISSIONS.STAFF_WRITE),
  validate(idParamSchema, 'params'),
  h(c.resetAdminPassword.bind(c))
);
router.post(
  '/users/:id/unlock',
  resolveTenant,
  requirePermission(PERMISSIONS.STAFF_WRITE),
  validate(idParamSchema, 'params'),
  h(c.unlockAdmin.bind(c))
);
router.get(
  '/users/:id/permissions',
  resolveTenant,
  requirePermission(PERMISSIONS.STAFF_READ),
  validate(idParamSchema, 'params'),
  h(c.getAdminPermissions.bind(c))
);
router.put(
  '/users/:id/permissions',
  resolveTenant,
  requirePermission(PERMISSIONS.STAFF_WRITE),
  validate(idParamSchema, 'params'),
  validate(permissionOverrideSchema),
  h(c.setAdminPermission.bind(c))
);

router.get('/permissions', h(c.listPermissionCatalogue.bind(c)));

// ---------------------------------------------------------------------------
// The caller's own shop. No resolveTenant on purpose: that middleware accepts a
// super admin's organizationId from the request, and this endpoint accepts
// nothing from the request at all - the shop is the principal's own.
// ---------------------------------------------------------------------------
router.get('/shop', requirePermission(PERMISSIONS.REPORTS_READ), h(c.getShop.bind(c)));
// Cash at the counter. Any staff login at the shop can approve or reject a waiting order: the
// cash is the shop's, and every decision is recorded against the person who made it.
router.get(
  '/shop/cash-approvals',
  requirePermission(PERMISSIONS.CASH_APPROVE),
  h(cashApprovalController.list.bind(cashApprovalController))
);
router.get(
  '/shop/cash-approvals/stream',
  requirePermission(PERMISSIONS.CASH_APPROVE),
  cashApprovalController.stream.bind(cashApprovalController)
);
router.post(
  '/shop/cash-approvals/:orderId/approve',
  requirePermission(PERMISSIONS.CASH_APPROVE),
  h(cashApprovalController.approve.bind(cashApprovalController))
);
router.post(
  '/shop/cash-approvals/:orderId/reject',
  requirePermission(PERMISSIONS.CASH_APPROVE),
  validate(cashRejectSchema),
  h(cashApprovalController.reject.bind(cashApprovalController))
);
// The shop turns cash on or off and sets its limit. Owners only.
router.put(
  '/shop/cash-settings',
  requirePermission(PERMISSIONS.SHOP_PROFILE_WRITE),
  validate(cashSettingsSchema),
  h(cashApprovalController.updateSettings.bind(cashApprovalController))
);

// The shop writes its own contact details, bank and UPI (owners), and its own rates
// (owners and managers). Each writes only to the caller's shop, as getShop reads only it.
router.put(
  '/shop/contact',
  requirePermission(PERMISSIONS.SHOP_PROFILE_WRITE),
  validate(shopContactSchema),
  h(c.updateOwnContact.bind(c))
);
router.put(
  '/shop/razorpay-keys',
  requirePermission(PERMISSIONS.SHOP_PROFILE_WRITE),
  validate(razorpayKeysSchema),
  h(c.updateOwnRazorpayKeys.bind(c))
);
router.put(
  '/shop/payout',
  requirePermission(PERMISSIONS.SHOP_PROFILE_WRITE),
  validate(payoutSchema),
  h(c.updateOwnPayout.bind(c))
);
router.put(
  '/shop/pricing',
  requirePermission(PERMISSIONS.SHOP_PRICING_WRITE),
  validate(shopPricingSchema),
  h(c.setOwnPricing.bind(c))
);

// The shop's printers, the paper each has loaded, and per paper type prices.
// Every route is scoped to the caller's own shop (see ShopOperationsController).
router.get(
  '/shop/printers',
  requirePermission(PERMISSIONS.PRINTERS_READ),
  h(shopOps.listPrinters.bind(shopOps))
);
router.get(
  '/shop/printers/:printerId/loadouts',
  requirePermission(PERMISSIONS.PRINTERS_READ),
  validate(printerIdParamSchema, 'params'),
  h(shopOps.getLoadouts.bind(shopOps))
);
router.put(
  '/shop/printers/:printerId/loadouts',
  requirePermission(PERMISSIONS.PRINTERS_MANAGE),
  validate(printerIdParamSchema, 'params'),
  validate(setLoadoutsSchema),
  h(shopOps.setLoadouts.bind(shopOps))
);
router.get(
  '/shop/prices',
  requirePermission(PERMISSIONS.PRICING_READ),
  validate(priceGridQuerySchema, 'query'),
  h(shopOps.getPriceGrid.bind(shopOps))
);
router.put(
  '/shop/prices',
  requirePermission(PERMISSIONS.SHOP_PRICING_WRITE),
  validate(setPriceGridSchema),
  h(shopOps.setPriceGrid.bind(shopOps))
);

// Monthly software subscription. The shop reads its bill and pays it here.
router.get('/billing/subscription', h(subscriptionController.get.bind(subscriptionController)));
router.post(
  '/billing/subscription/pay',
  requirePermission(PERMISSIONS.BILLING_PAY),
  h(subscriptionController.pay.bind(subscriptionController))
);

// Platform, read-only: every shop's printers, loadouts and prices. Super admins only.
router.get(
  '/platform/shops',
  requireSuperAdmin,
  requirePermission(PERMISSIONS.ORGS_READ),
  h(platformShopsController.listShops.bind(platformShopsController))
);
router.get(
  '/platform/prices',
  requireSuperAdmin,
  requirePermission(PERMISSIONS.ORGS_READ),
  h(platformShopsController.currentRates.bind(platformShopsController))
);
router.get(
  '/platform/shops/:organizationId/overview',
  requireSuperAdmin,
  requirePermission(PERMISSIONS.ORGS_READ),
  validate(shopIdParamSchema, 'params'),
  h(platformShopsController.shopOverview.bind(platformShopsController))
);

// Permanent removal of a shop and everything attached to it. Super admins only,
// and each call must carry a current authenticator code (the one used at sign-in).
router.get(
  '/platform/shops/:organizationId/erase-preview',
  requireSuperAdmin,
  requirePermission(PERMISSIONS.ORGS_WRITE),
  validate(shopIdParamSchema, 'params'),
  h(platformShopsController.previewErase.bind(platformShopsController))
);
router.post(
  '/platform/shops/:organizationId/erase',
  requireSuperAdmin,
  requirePermission(PERMISSIONS.ORGS_WRITE),
  validate(shopIdParamSchema, 'params'),
  validate(eraseShopSchema),
  h(platformShopsController.eraseShop.bind(platformShopsController))
);

// The same for one printer, with its own prints, payments and refunds. Super admins only,
// with the authenticator code. Still-open items are shown first and do not stop it.
router.get(
  '/platform/printers/:printerId/erase-preview',
  requireSuperAdmin,
  requirePermission(PERMISSIONS.PRINTERS_MANAGE),
  validate(printerRefParamSchema, 'params'),
  h(platformPrintersController.previewErase.bind(platformPrintersController))
);
router.post(
  '/platform/printers/:printerId/erase',
  requireSuperAdmin,
  requirePermission(PERMISSIONS.PRINTERS_MANAGE),
  validate(printerRefParamSchema, 'params'),
  validate(erasePrinterSchema),
  h(platformPrintersController.erasePrinter.bind(platformPrintersController))
);

// ---------------------------------------------------------------------------
// Reports — the shop dashboard
// ---------------------------------------------------------------------------
router.get(
  '/reports/summary',
  validate(reportQuerySchema, 'query'),
  resolveTenant,
  requirePermission(PERMISSIONS.REPORTS_READ),
  h(c.getSummary.bind(c))
);
router.get(
  '/reports/series',
  validate(reportQuerySchema, 'query'),
  resolveTenant,
  requirePermission(PERMISSIONS.REPORTS_READ),
  h(c.getTimeSeries.bind(c))
);
router.get(
  '/reports/kiosks',
  validate(reportQuerySchema, 'query'),
  resolveTenant,
  requirePermission(PERMISSIONS.REPORTS_READ),
  h(c.getKioskBreakdown.bind(c))
);
router.get(
  '/reports/sessions',
  validate(reportQuerySchema, 'query'),
  resolveTenant,
  requirePermission(PERMISSIONS.SESSIONS_READ),
  h(c.listSessions.bind(c))
);
router.get(
  '/reports/sessions/export',
  validate(reportQuerySchema, 'query'),
  resolveTenant,
  requirePermission(PERMISSIONS.EXPORT_DATA),
  h(c.exportSessions.bind(c))
);

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------
router.get(
  '/printers',
  resolveTenant,
  requirePermission(PERMISSIONS.PRINTERS_READ),
  h(c.getPrinterHealth.bind(c))
);
router.get(
  '/attention',
  resolveTenant,
  requirePermission(PERMISSIONS.REPORTS_READ),
  h(c.getAttentionQueue.bind(c))
);
router.get(
  '/audit',
  validate(auditQuerySchema, 'query'),
  resolveTenant,
  requirePermission(PERMISSIONS.AUDIT_READ),
  h(c.listAudit.bind(c))
);
router.get(
  '/audit/actions',
  requirePermission(PERMISSIONS.AUDIT_READ),
  h(c.listAuditActions.bind(c))
);

// ---------------------------------------------------------------------------
// Platform reports — super admin
// ---------------------------------------------------------------------------
router.get(
  '/reports/organizations',
  requireSuperAdmin,
  validate(periodQuerySchema, 'query'),
  h(c.getOrganizationComparison.bind(c))
);
router.get('/queue/status', requireSuperAdmin, h(c.getQueueStatus.bind(c)));

// ---------------------------------------------------------------------------
// Kiosks
//
// Creation is platform-only. Editing name, location and service status is open
// to shop staff with printers:manage, for their own kiosks only — taking a
// kiosk out of service is an everyday shop decision.
// ---------------------------------------------------------------------------
router.post('/kiosks', requireSuperAdmin, validate(createKioskSchema), h(c.createKiosk.bind(c)));
router.patch(
  '/kiosks/:id',
  requirePermission(PERMISSIONS.PRINTERS_MANAGE),
  validate(idParamSchema, 'params'),
  validate(updateKioskSchema),
  h(c.updateKiosk.bind(c))
);

// ---------------------------------------------------------------------------
// Printer credentials
//
// Enrolling and rotating mint a secret, so they are platform-only. Revoking is
// also open to a shop owner for their own printers: a stolen Pi should be
// cut off at once, not after a support ticket.
// ---------------------------------------------------------------------------
router.post(
  '/printers/enroll',
  requireSuperAdmin,
  validate(adminEnrollPrinterSchema),
  h(c.enrollPrinter.bind(c))
);
router.patch(
  '/printers/:printerId',
  resolveTenant,
  requirePermission(PERMISSIONS.PRINTERS_MANAGE),
  validate(printerParamSchema, 'params'),
  validate(updatePrinterSchema),
  h(c.updatePrinter.bind(c))
);
router.post(
  '/printers/:printerId/rotate-key',
  requireSuperAdmin,
  validate(printerParamSchema, 'params'),
  h(c.rotatePrinterKey.bind(c))
);
router.post(
  '/printers/:printerId/revoke',
  requirePermission(PERMISSIONS.PRINTERS_MANAGE),
  validate(printerParamSchema, 'params'),
  h(c.revokePrinterKey.bind(c))
);

// ---------------------------------------------------------------------------
// Pricing — readable by shops, writable only by the platform
// ---------------------------------------------------------------------------
router.get(
  '/pricing',
  resolveTenant,
  requirePermission(PERMISSIONS.PRICING_READ),
  h(c.getPricing.bind(c))
);
router.get(
  '/pricing/lists',
  resolveTenant,
  requirePermission(PERMISSIONS.PRICING_READ),
  h(c.listPriceLists.bind(c))
);
// requireSuperAdmin as well as the permission: createPriceList takes its
// organizationId from the request body and does not check it against the
// caller, so anyone who held pricing:write could publish rates for any shop -
// or, with a null organizationId, for the whole platform. No shop role carries
// the permission today; this keeps that true if a role or override ever changes.
router.post(
  '/pricing/lists',
  requireSuperAdmin,
  requirePermission(PERMISSIONS.PRICING_WRITE),
  validate(createPriceListSchema),
  h(c.createPriceList.bind(c))
);

// ---------------------------------------------------------------------------
// Revenue split (Model 2 · Option A) — read by the partner, written only by the
// platform. As with pricing, requireSuperAdmin sits beside the permission: the
// write takes organizationId from the body, so the permission alone would not
// stop a shop that was ever granted it from setting its own split.
// ---------------------------------------------------------------------------
router.get(
  '/revenue-split',
  resolveTenant,
  requirePermission(PERMISSIONS.SPLIT_READ),
  h(revenueSplitController.getSplit.bind(revenueSplitController))
);
router.get(
  '/revenue-split/summary',
  resolveTenant,
  requirePermission(PERMISSIONS.SPLIT_READ),
  validate(periodQuerySchema, 'query'),
  h(revenueSplitController.getSplitSummary.bind(revenueSplitController))
);
router.post(
  '/revenue-split',
  requireSuperAdmin,
  requirePermission(PERMISSIONS.SPLIT_WRITE),
  validate(setRevenueSplitSchema),
  h(revenueSplitController.setSplit.bind(revenueSplitController))
);

// ---------------------------------------------------------------------------
// Model 1 billing (hardware sale and monthly software). The partner reads its
// own contract; every write is a super-admin action, audited in the controller.
// ---------------------------------------------------------------------------
router.get(
  '/billing/contract',
  resolveTenant,
  requirePermission(PERMISSIONS.BILLING_READ),
  h(billingController.getContract.bind(billingController))
);
router.get(
  '/billing/plans',
  requireSuperAdmin,
  h(billingController.listPlans.bind(billingController))
);
router.post(
  '/billing/plans',
  requireSuperAdmin,
  requirePermission(PERMISSIONS.BILLING_WRITE),
  validate(setBillingPlanSchema),
  h(billingController.setPlan.bind(billingController))
);
router.get(
  '/billing/contracts',
  requireSuperAdmin,
  h(billingController.listContracts.bind(billingController))
);
router.post(
  '/billing/contract',
  requireSuperAdmin,
  requirePermission(PERMISSIONS.BILLING_WRITE),
  validate(recordBillingSaleSchema),
  h(billingController.recordSale.bind(billingController))
);
router.post(
  '/billing/contract/go-live',
  requireSuperAdmin,
  requirePermission(PERMISSIONS.BILLING_WRITE),
  validate(markBillingLiveSchema),
  h(billingController.markLive.bind(billingController))
);
router.post(
  '/billing/charges/:chargeId/settle',
  requireSuperAdmin,
  requirePermission(PERMISSIONS.BILLING_WRITE),
  validate(chargeParamSchema, 'params'),
  validate(settleChargeSchema),
  h(billingController.settleCharge.bind(billingController))
);

// ---------------------------------------------------------------------------
// Partner onboarding. The whole wizard is platform-only: a shop cannot create
// itself, and a partner's documents are read only by a super admin.
// ---------------------------------------------------------------------------
router.get(
  '/onboarding/drafts',
  requireSuperAdmin,
  requirePermission(PERMISSIONS.ORGS_READ),
  h(onboardingController.listDrafts.bind(onboardingController))
);
router.post(
  '/onboarding/drafts',
  requireSuperAdmin,
  requirePermission(PERMISSIONS.ORGS_WRITE),
  h(onboardingController.createDraft.bind(onboardingController))
);
router.get(
  '/onboarding/drafts/:draftId',
  requireSuperAdmin,
  requirePermission(PERMISSIONS.ORGS_READ),
  validate(draftParamSchema, 'params'),
  h(onboardingController.getDraft.bind(onboardingController))
);
router.put(
  '/onboarding/drafts/:draftId',
  requireSuperAdmin,
  requirePermission(PERMISSIONS.ORGS_WRITE),
  validate(draftParamSchema, 'params'),
  validate(draftPatchSchema),
  h(onboardingController.patchDraft.bind(onboardingController))
);
router.post(
  '/onboarding/drafts/:draftId/documents',
  requireSuperAdmin,
  requirePermission(PERMISSIONS.ORGS_WRITE),
  validate(draftParamSchema, 'params'),
  uploadDocument,
  validate(documentKindSchema),
  h(onboardingController.addDocument.bind(onboardingController))
);
router.delete(
  '/onboarding/drafts/:draftId/documents/:docId',
  requireSuperAdmin,
  requirePermission(PERMISSIONS.ORGS_WRITE),
  validate(draftDocumentParamSchema, 'params'),
  h(onboardingController.removeDocument.bind(onboardingController))
);
router.post(
  '/onboarding/drafts/:draftId/complete',
  requireSuperAdmin,
  requirePermission(PERMISSIONS.ORGS_WRITE),
  validate(draftParamSchema, 'params'),
  h(onboardingController.complete.bind(onboardingController))
);
router.get(
  '/organizations/:id/documents',
  requireSuperAdmin,
  requirePermission(PERMISSIONS.ORGS_READ),
  validate(idParamSchema, 'params'),
  h(onboardingController.listPartnerDocuments.bind(onboardingController))
);
router.get(
  '/organizations/:id/documents/:docId/download',
  requireSuperAdmin,
  requirePermission(PERMISSIONS.ORGS_READ),
  validate(partnerDocumentParamSchema, 'params'),
  h(onboardingController.downloadPartnerDocument.bind(onboardingController))
);

// ---------------------------------------------------------------------------
// Leads (MPrint Web contact form) — platform-level, super admin only
// ---------------------------------------------------------------------------
router.get(
  '/leads',
  requireSuperAdmin,
  validate(listLeadsSchema, 'query'),
  h(leadController.listLeads.bind(leadController))
);

// ---------------------------------------------------------------------------
// Refunds — paid jobs that never printed. Shop owners for their own shop's
// jobs (the service scopes by tenant), super admins for any.
// ---------------------------------------------------------------------------
router.post(
  '/print-jobs/:jobId/refund',
  resolveTenant,
  requirePermission(PERMISSIONS.REFUNDS_ISSUE),
  validate(refundJobParamsSchema, 'params'),
  validate(refundJobBodySchema),
  h(refundController.refundJob.bind(refundController))
);

// ---------------------------------------------------------------------------
// Physical outcome — what came out of the printer, recorded by an operator
// after checking the output. The printer's CUPS evidence is shown here but
// never decides it. Platform scope only.
// ---------------------------------------------------------------------------
router.get(
  '/print-jobs/:jobId/physical-outcome',
  requireSuperAdmin,
  validate(jobIdParamSchema, 'params'),
  h(physicalOutcomeController.getForOperator.bind(physicalOutcomeController))
);
router.post(
  '/print-jobs/:jobId/physical-outcome',
  requireSuperAdmin,
  validate(jobIdParamSchema, 'params'),
  validate(operatorOutcomeSchema),
  h(physicalOutcomeController.recordOutcome.bind(physicalOutcomeController))
);

// Kept for symmetry with requireTenant's intended use in future endpoints that
// cannot be answered platform-wide.
export { requireTenant };

export default router;
