import { Request, RequestHandler, Router } from 'express';
import { z } from 'zod';
import { UnauthorizedError } from '../../../../shared/errors/app.error';
import { RecordedPayrollPayments, recordedMethods } from '../../infrastructure/persistence/repositories/recorded-payroll-payments';

const id = z.string().uuid().transform(value => value.toLowerCase());
const key = z.string().min(1).max(200);
const amount = z.string().regex(/^(0|[1-9]\d{0,15})(\.\d{1,2})?$/);
const payment = z.object({
  paymentDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  method: z.enum(recordedMethods),
  reference: z.string().trim().min(3).max(200),
  idempotencyKey: key,
}).strict();
const individual = payment.extend({ amount });
const confirm = payment.extend({
  method: z.enum(recordedMethods).optional(),
  expectedBalances: z.array(z.object({
    resultId: id, balance: z.string().regex(/^-?(0|[1-9]\d{0,15})(\.\d{1,2})?$/),
  }).strict()),
});
const reverse = z.object({ reason: z.string().trim().min(3).max(1000), idempotencyKey: key }).strict();

export function createRecordedPaymentRoutes(service: RecordedPayrollPayments,
  requirePermission: (name: string) => RequestHandler) {
  const router = Router();
  const read = requirePermission('payments:recorded:read');
  const manage = requirePermission('payments:recorded:manage');
  const respond = (operation: (req: Request, companyId: number, actor: number) => Promise<object>): RequestHandler =>
    async (req, res, next) => {
      try {
        if (!req.tenant?.companyId || !req.user?.userId) throw new UnauthorizedError();
        const data = await operation(req, req.tenant.companyId, req.user.userId);
        res.setHeader('Cache-Control', 'no-store');
        res.status(200).json({ success: true, data });
      } catch (error) {
        next(error);
      }
    };
  router.get('/results/:id', read, respond((req, companyId) => service.resultBalance(companyId, id.parse(req.params.id))));
  router.get('/periods/:id', read, respond((req, companyId) => service.periodBalances(companyId, id.parse(req.params.id))));
  router.post('/results/:id', manage, respond((req, companyId, actor) =>
    service.record(companyId, actor, id.parse(req.params.id), individual.parse(req.body))));
  router.post('/movements/:id/reverse', manage, respond((req, companyId, actor) =>
    service.reverse(companyId, actor, id.parse(req.params.id), reverse.parse(req.body))));
  router.post('/periods/:id/confirm', manage, respond((req, companyId, actor) =>
    service.confirmPeriod(companyId, actor, id.parse(req.params.id), confirm.parse(req.body))));
  return router;
}
