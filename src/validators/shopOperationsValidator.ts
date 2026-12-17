import Joi from 'joi';

const paperTypeCode = Joi.string()
  .pattern(/^[A-Z0-9_]{1,40}$/)
  .messages({ 'string.pattern.base': 'Paper type must be a catalogue code such as A4_GLOSSY' });

export const printerIdParamSchema = Joi.object({
  printerId: Joi.string().uuid().required(),
});

/** The paper types a printer has loaded. Every code named is enabled; the rest are turned off. */
export const setLoadoutsSchema = Joi.object({
  paperTypeCodes: Joi.array().items(paperTypeCode).max(50).required(),
}).unknown(false);

export const priceGridQuerySchema = Joi.object({
  kioskId: Joi.string().uuid().optional(),
}).unknown(false);

/** One or more rates for a shop, or for one of its kiosks when kioskId is given. */
export const setPriceGridSchema = Joi.object({
  kioskId: Joi.string().uuid().allow(null).optional(),
  rates: Joi.array()
    .items(
      Joi.object({
        paperType: paperTypeCode.required(),
        colorMode: Joi.string().valid('bw', 'color').required(),
        /** single: price per page. double: price per physical sheet. Defaults to single. */
        printSides: Joi.string().valid('single', 'double').default('single'),
        /** The band this price starts at: from this many units, across copies. The first band is 1. */
        minUnits: Joi.number().integer().min(1).max(100000).default(1),
        pricePerPage: Joi.number().min(0).max(1000).precision(2).required(),
      }).unknown(false)
    )
    .min(1)
    .max(200)
    .required(),
}).unknown(false);
