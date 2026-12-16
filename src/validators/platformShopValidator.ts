import Joi from 'joi';

export const shopIdParamSchema = Joi.object({
  organizationId: Joi.string().uuid().required(),
});

/**
 * Erase confirmation. The code is a six-digit authenticator code or a recovery
 * code; the service checks it. The slug must be typed back exactly.
 */
export const eraseShopSchema = Joi.object({
  code: Joi.string().trim().min(6).max(24).required(),
  confirmSlug: Joi.string().trim().min(1).max(100).required(),
});

/** A printer, by its own id (as the Pi reports it) or by its row id. */
export const printerRefParamSchema = Joi.object({
  printerId: Joi.string().trim().min(1).max(100).required(),
});

/** Printer erase confirmation: the code, and the printer's id typed back exactly. */
export const erasePrinterSchema = Joi.object({
  code: Joi.string().trim().min(6).max(24).required(),
  confirmPrinterId: Joi.string().trim().min(1).max(100).required(),
});
