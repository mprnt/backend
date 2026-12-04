import Joi from 'joi';

export const shopIdParamSchema = Joi.object({
  organizationId: Joi.string().uuid().required(),
});
