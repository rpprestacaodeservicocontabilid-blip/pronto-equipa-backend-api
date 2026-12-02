import { Request, RequestHandler, Router } from 'express';
import { z } from 'zod';
import { UnauthorizedError } from '../../../shared/errors/app.error';
import { AuditRecorderPort } from '../../audit/application/ports/audit-recorder.port';
import { allowanceAmountPattern } from '../../salary-structure/domain/recurring-allowance';
import { cessationDate, grossCessationInput } from '../domain/gross-cessation';
import { netCessationInput } from '../domain/net-cessation';
import { renderCessationNetPdf } from '../infrastructure/cessation-net-pdf';
import { SequelizeCessationPreparations } from '../infrastructure/sequelize-cessation-preparations';

const keySchema = z.object({ employeeId: z.string().uuid(), endDate: cessationDate });
const readQuery = z.object({ revision: z.coerce.number().int().min(1).max(2147483647).optional() }).strict();
const fiscalRevision = z.number().int().min(1).max(2147483646);
const previewNetSchema = z.object({ expectedRevision: fiscalRevision, input: netCessationInput }).strict();
const saveNetSchema = previewNetSchema.extend({ calculationHash: z.string().regex(/^[a-f0-9]{64}$/) });
const pdfQuery = z.object({ revision: z.coerce.number().int().min(1).max(2147483647) }).strict();
const saveSchema = z.object({
  expectedRevision: z.number().int().min(0).max(2147483646),
  confirmedSources: z.object({
    admissionDate: cessationDate, salaryHistoryId: z.number().int().positive(),
    base: z.string().regex(allowanceAmountPattern),
  }).strict(),
  input: grossCessationInput,
}).strict();

export function createCessationRoutes(options: {
  requirePermission: (permission: string) => RequestHandler;
  audit: AuditRecorderPort;
}, service = new SequelizeCessationPreparations()) {
  const router = Router();
  const manage = options.requirePermission('cessation:manage');
  const endpoint = (handler: (req: Request, companyId: number, actor: number) => Promise<unknown>,
    status = 200): RequestHandler => async (req, res, next) => {
    try {
      if (!req.tenant?.companyId || !req.user?.userId) throw new UnauthorizedError();
      const data = await handler(req, req.tenant.companyId, req.user.userId);
      res.setHeader('Cache-Control', 'no-store');
      res.status(status).json({ success: true, data });
    } catch (error) {
      next(error);
    }
  };
  router.get('/:employeeId/:endDate/context', manage, endpoint((req, companyId) =>
    service.context(companyId, keySchema.parse(req.params))));
  router.post('/:employeeId/:endDate/net/preview', manage, endpoint((req, companyId) =>
    service.previewNet(companyId, keySchema.parse(req.params), previewNetSchema.parse(req.body))));
  router.post('/:employeeId/:endDate/net', manage, endpoint(async (req, companyId, actorUserId) => {
    const row = await service.saveNet(companyId, actorUserId, keySchema.parse(req.params), saveNetSchema.parse(req.body));
    await options.audit.record({
      companyId, actorUserId, action: 'cessation.net-saved', entityType: 'cessation_preparation', entityId: row.id,
    });
    return { preparation: row.toJSON() };
  }, 201));
  router.get('/:employeeId/:endDate/net/pdf', manage, async (req, res, next) => {
    try {
      if (!req.tenant?.companyId || !req.user?.userId) throw new UnauthorizedError();
      const { revision } = pdfQuery.parse(req.query);
      const data = await service.exportNet(req.tenant.companyId, keySchema.parse(req.params), revision);
      const pdf = await renderCessationNetPdf(data.fiscalMemory, data.endDate, data.revision);
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Disposition', `attachment; filename="cessacao-${data.endDate}-r${revision}.pdf"`);
      res.type('application/pdf').send(pdf);
    } catch (error) {
      next(error);
    }
  });
  router.get('/:employeeId/:endDate', manage, endpoint((req, companyId) =>
    service.get(companyId, keySchema.parse(req.params), readQuery.parse(req.query).revision)));
  router.put('/:employeeId/:endDate', manage, endpoint(async (req, companyId, actorUserId) => {
    const row = await service.save(companyId, actorUserId, keySchema.parse(req.params), saveSchema.parse(req.body));
    await options.audit.record({
      companyId, actorUserId, action: 'cessation.preparation-saved', entityType: 'cessation_preparation', entityId: row.id,
    });
    return { preparation: row.toJSON(), requiresReconfirmation: true };
  }, 201));
  return router;
}
