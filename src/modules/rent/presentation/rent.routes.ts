import { Request, RequestHandler, Router } from 'express';
import { z } from 'zod';
import { UnauthorizedError } from '../../../shared/errors/app.error';
import type { TransactionalAuditPort } from '../../audit/application/ports/audit-engine.ports';
import { rentConfiguration, rentDelivery, rentFingerprint, rentReview, rentRevision, rentWorkerInput, rentYear } from '../domain/rent';
import { rentPdf, rentXlsx } from '../infrastructure/rent-exports';
import { SequelizeRent } from '../infrastructure/sequelize-rent';

const configure = z.object({ expectedRevision: rentRevision, configuration: rentConfiguration }).strict();
const worker = z.object({ expectedRevision: rentRevision, worker: rentWorkerInput }).strict();
const review = z.object({ expectedRevision: rentRevision, fingerprint: rentFingerprint, confirmations: rentReview }).strict();
const delivery = z.object({ expectedRevision: rentRevision, delivery: rentDelivery }).strict();
const format = z.enum(['json', 'pdf', 'xlsx']);

export function createRentRoutes(options: { requirePermission: (name: string) => RequestHandler; audit: TransactionalAuditPort },
  service = new SequelizeRent(undefined, options.audit)) {
  const router = Router();
  const manage = options.requirePermission('rent:manage');
  const scope = (req: Request) => {
    if (!req.tenant?.companyId || !req.user?.userId) throw new UnauthorizedError();
    return { company: req.tenant.companyId, actor: req.user.userId, year: rentYear.parse(req.params.year) };
  };
  const endpoint = (handler: (req: Request, context: ReturnType<typeof scope>) => Promise<unknown>): RequestHandler => async (req, res, next) => {
    try {
      const data = await handler(req, scope(req));
      res.setHeader('Cache-Control', 'no-store');
      res.json({ success: true, data });
    } catch (error) {
      next(error);
    }
  };
  router.get('/:year', manage, endpoint((_req, { company, year }) => service.get(company, year)));
  router.put('/:year', manage, endpoint((req, { company, year, actor }) => {
    const body = configure.parse(req.body);
    return service.configure(company, year, actor, body.expectedRevision, body.configuration);
  }));
  router.put('/:year/workers/:employeeId', manage, endpoint((req, { company, year, actor }) => {
    const body = worker.parse(req.body);
    const employeeId = z.uuid().parse(req.params.employeeId).toLowerCase();
    return service.saveWorker(company, year, actor, body.expectedRevision, employeeId, body.worker);
  }));
  router.put('/:year/review', manage, endpoint((req, { company, year, actor }) => {
    const body = review.parse(req.body);
    return service.review(company, year, actor, body.expectedRevision, body.fingerprint, body.confirmations);
  }));
  router.put('/:year/delivery', manage, endpoint((req, { company, year, actor }) => {
    const body = delivery.parse(req.body);
    return service.declareDelivery(company, year, actor, body.expectedRevision, body.delivery);
  }));
  router.get('/:year/exports/:format', manage, async (req, res, next) => {
    try {
      const { company, year } = scope(req);
      const output = format.parse(req.params.format);
      res.setHeader('Cache-Control', 'no-store');
      if (output === 'json') {
        const packet = await service.packet(company, year);
        res.setHeader('Content-Disposition', `attachment; filename="rent-${year}.json"`);
        res.json(packet);
        return;
      }
      const view = await service.get(company, year);
      const body = output === 'pdf' ? await rentPdf(view) : rentXlsx(view);
      res.setHeader('Content-Disposition', `attachment; filename="rent-${year}.${output}"`);
      res.type(output === 'pdf' ? 'application/pdf'
        : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').send(body);
    } catch (error) {
      next(error);
    }
  });
  return router;
}
