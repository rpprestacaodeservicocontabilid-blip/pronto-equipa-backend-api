import { Router, type Request, type RequestHandler } from 'express';
import { z } from 'zod';
import { UnauthorizedError } from '../../../../shared/errors/app.error';
import { administrativeParameter, parameterMonth } from '../../domain/administrative-parameters';
import { SequelizeAdministrativeParameters } from '../../infrastructure/persistence/sequelize-administrative-parameters';

const revision = z.number().int().positive().max(2147483646);
const series = z.uuid().transform(value => value.toLowerCase());
const revise = z.object({ expectedRevision: revision, parameter: administrativeParameter }).strict();
const validate = z.object({ expectedRevision: revision }).strict();
const revoke = validate.extend({ reason: z.string().trim().min(1).max(1000) });

export function createAdministrativeParameterRoutes(service: SequelizeAdministrativeParameters,
  requirePermission: (permission: string) => RequestHandler) {
  const router = Router();
  const manage = requirePermission('legal-parameters:manage');
  const decide = requirePermission('legal-parameters:validate');
  const endpoint = (operation: (req: Request, companyId: number, actor: number) => Promise<unknown>,
    status = 200): RequestHandler => async (req, res, next) => {
    try {
      if (!req.tenant?.companyId || !req.user?.userId) throw new UnauthorizedError();
      const result = await operation(req, req.tenant.companyId, req.user.userId);
      res.set('Cache-Control', 'private, no-store').status(status).json({ success: true, data: result });
    } catch (error) { next(error); }
  };
  router.get('/', manage, endpoint((_req, company) => service.list(company)));
  router.get('/eligibility', manage, endpoint((req, company) => service.eligibility(company, parameterMonth.parse(req.query.month))));
  router.get('/:id', manage, endpoint((req, company) => service.history(company, series.parse(req.params.id))));
  router.post('/', manage, endpoint((req, company, actor) => service.create(company, actor, administrativeParameter.parse(req.body)), 201));
  router.put('/:id', manage, endpoint((req, company, actor) => {
    const body = revise.parse(req.body);
    return service.revise(company, actor, series.parse(req.params.id), body.expectedRevision, body.parameter);
  }));
  router.post('/:id/validate', decide, endpoint((req, company, actor) =>
    service.transition(company, actor, series.parse(req.params.id), validate.parse(req.body).expectedRevision, 'validate')));
  router.post('/:id/revoke', decide, endpoint((req, company, actor) => {
    const body = revoke.parse(req.body);
    return service.transition(company, actor, series.parse(req.params.id), body.expectedRevision, 'revoke', body.reason);
  }));
  return router;
}
