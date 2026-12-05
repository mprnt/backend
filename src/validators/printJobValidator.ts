import Joi from 'joi';
import { NextFunction, Request, Response } from 'express';
import { MAX_COPIES_PER_JOB } from '../config/printLimits';

/** A paper type code from the catalogue, e.g. A4_GLOSSY. Existence is checked in the service. */
const paperTypeCode = Joi.string()
  .pattern(/^[A-Z0-9_]{1,40}$/)
  .messages({ 'string.pattern.base': 'Paper type must be a catalogue code such as A4_GLOSSY' });

export const printSettingsSchema = Joi.object({
  colorMode: Joi.string().valid('bw', 'color').required().messages({
    'any.required': 'Color mode is required',
    'any.only': 'Color mode must be either "bw" or "color"',
  }),

  copies: Joi.number()
    .integer()
    .min(1)
    .max(MAX_COPIES_PER_JOB)
    .default(1)
    .messages({
      'number.base': 'Copies must be a number',
      'number.min': 'Copies must be at least 1',
      'number.max': `Copies cannot exceed ${MAX_COPIES_PER_JOB}`,
    }),

  pageRange: Joi.string().valid('all', 'custom').default('all').messages({
    'any.only': 'Page range must be either "all" or "custom"',
  }),

  customRange: Joi.string()
    .when('pageRange', {
      is: 'custom',
      then: Joi.required(),
      otherwise: Joi.forbidden(),
    })
    .messages({
      'any.required': 'Custom range is required when page range is "custom"',
      'any.unknown': 'Custom range should not be provided when page range is "all"',
    }),

  printSides: Joi.string().valid('single', 'double').default('single').messages({
    'any.only': 'Print sides must be either "single" or "double"',
  }),

  paperType: paperTypeCode,

  paperSize: Joi.string().valid('a4', 'a3', 'letter').messages({
    'any.only': 'Paper size must be "a4", "a3" or "letter"',
  }),

  orientation: Joi.string().valid('portrait', 'landscape').default('portrait').messages({
    'any.only': 'Orientation must be either "portrait" or "landscape"',
  }),
});

export const createPrintJobSchema = Joi.object({
  colorMode: Joi.string().valid('bw', 'color').required(),
  copies: Joi.number().integer().min(1).max(MAX_COPIES_PER_JOB).default(1),
  pageRange: Joi.string().valid('all', 'custom').default('all'),
  customRange: Joi.string().when('pageRange', {
    is: 'custom',
    then: Joi.required(),
    otherwise: Joi.forbidden(),
  }),
  printSides: Joi.string().valid('single', 'double').default('single'),
  paperType: paperTypeCode,
  paperSize: Joi.string().valid('a4', 'a3', 'letter'),
  orientation: Joi.string().valid('portrait', 'landscape').default('portrait'),
});

export const updatePrintJobSettingsSchema = Joi.object({
  colorMode: Joi.string().valid('bw', 'color').optional(),
  copies: Joi.number().integer().min(1).max(MAX_COPIES_PER_JOB).optional(),
  pageRange: Joi.string().valid('all', 'custom').optional(),
  customRange: Joi.string().optional(),
  printSides: Joi.string().valid('single', 'double').optional(),
  paperType: paperTypeCode.optional(),
  paperSize: Joi.string().valid('a4', 'a3', 'letter').optional(),
  orientation: Joi.string().valid('portrait', 'landscape').optional(),
}).min(1);

export const getPrintJobSchema = Joi.object({
  jobId: Joi.string().uuid().required().messages({
    'string.guid': 'Invalid job ID format',
    'any.required': 'Job ID is required',
  }),
});

export const validateJobIdParam = (req: Request, res: Response, next: NextFunction): void => {
  const { jobId } = req.params;
  const { error } = Joi.string().uuid().required().validate(jobId);

  if (error) {
    res.status(400).json({
      status: 'error',
      message: 'Invalid job ID format',
      errors: [{ field: 'jobId', message: error.message }],
    });
    return;
  }

  next();
};
