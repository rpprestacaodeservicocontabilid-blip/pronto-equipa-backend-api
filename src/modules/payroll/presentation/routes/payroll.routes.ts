import { RequestHandler, Router } from 'express';
import { z } from 'zod';
import { UnauthorizedError } from '../../../../shared/errors/app.error';
import { AuditRecorderPort } from '../../../audit/application/ports/audit-recorder.port';
import { PayrollController } from '../controllers/payroll.controller';
import {
  payrollIdSchema as id,
  payrollPeriodSchema as dates,
  payrollVersionSchema as version,
  payrollRunSchema as run,
} from '../schemas/payroll.schema';
import { PayrollWorkflowService } from '../../application/use-cases/payroll-workflow.service';
import { estimateDaytimeOvertime, monthlyRubrics, simulateSamplePayroll } from '../../../payroll-engine/presentation/internal/payroll-simulation.operation';
import { ao2026Definition } from '../../../payroll-engine/domain/rules/ao-2026';
import { exportInss, exportIrt } from '../../infrastructure/adapters/payroll-statutory-exports';
import { exportBai } from '../../infrastructure/adapters/sequelize-bai-export';
import { loadEmploymentDeclaration } from '../../infrastructure/adapters/sequelize-employment-declaration';
import { renderEmploymentDeclaration } from '../../infrastructure/employment-declaration-renderer';
import { declarationFormats } from '../../domain/employment-declaration';

const christmasEntry = z.object({
  employeeId: id, fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  confirmedMonths: z.number().int().min(0).max(12), confirmEffectiveService: z.literal(true),
}).strict();
const christmasTerms = { expectedVersion: z.number().int().positive(), percentage: z.union([z.literal(50), z.literal(100)]) };
const individualChristmas = christmasEntry.extend({ ...christmasTerms, foundation: z.string().trim().max(1000).optional() });
const batchChristmas = z.object({ ...christmasTerms, foundation: z.string().trim().max(200).optional(),
  items: z.array(christmasEntry).min(1).max(5000) }).strict();

export function createPayrollRoutes(options: {
  requirePermission: (permission: string) => RequestHandler;
  audit: AuditRecorderPort;
  service: PayrollWorkflowService;
}): { routes: Router } {
  const routes = Router();
  const repository = options.service;
  const handler = new PayrollController(options.audit).handle;
  routes.post(
    '/engine/simulate',
    options.requirePermission('payroll:read'),
    options.requirePermission('payroll:runs:create'),
    handler(simulateSamplePayroll),
  );
  routes.get('/engine/profile', options.requirePermission('payroll:read'), handler(async () => ao2026Definition));
  routes.post('/engine/daytime-overtime', options.requirePermission('payroll:read'), handler(estimateDaytimeOvertime));
  for (const entity of ['periods', 'runs'] as const) {
    routes.get(
      `/${entity}`,
      options.requirePermission('payroll:read'),
      handler((req, tenant) => {
        const query = z
          .object({
            page: z.coerce.number().int().positive().default(1),
            limit: z.coerce.number().int().min(1).max(100).default(20),
          })
          .parse(req.query);
        return repository.list(tenant, entity, query.page, query.limit);
      }),
    );
    routes.get(
      `/${entity}/:id`,
      options.requirePermission('payroll:read'),
      handler((req, tenant) => repository.get(tenant, entity, id.parse(req.params.id))),
    );
  }
  routes.post(
    '/periods',
    options.requirePermission('payroll:periods:create'),
    handler(
      (req, tenant, actor) => repository.createPeriod(tenant, actor, dates.parse(req.body)),
      'payroll.period.created',
      201,
    ),
  );
  routes.get('/years', options.requirePermission('payroll:read'), handler((_req, tenant) =>
    repository.listYears(tenant)));
  routes.post('/years', options.requirePermission('payroll:periods:create'), handler((req, tenant, actor) =>
    repository.createYear(tenant, actor, z.object({ year: z.number().int().min(2000).max(2100) }).strict().parse(req.body).year)));
  for (const action of ['open', 'close'] as const)
    routes.post(
      `/periods/:id/${action}`,
      options.requirePermission(`payroll:periods:${action}`),
      handler(
        (req, tenant, actor) =>
          repository.changePeriod(
            tenant,
            actor,
            id.parse(req.params.id),
            version.parse(req.body).expectedVersion,
            action,
          ),
        `payroll.period.${action}`,
      ),
    );
  routes.post(
    '/runs',
    options.requirePermission('payroll:runs:create'),
    handler(
      (req, tenant, actor) => repository.createRun(tenant, actor, run.parse(req.body)),
      'payroll.run.created',
      201,
    ),
  );
  routes.post(
    '/runs/:id/cancel',
    options.requirePermission('payroll:runs:cancel'),
    handler(
      (req, tenant, actor) =>
        repository.cancel(
          tenant,
          actor,
          id.parse(req.params.id),
          version.parse(req.body).expectedVersion,
        ),
      'payroll.run.cancelled',
    ),
  );
  routes.patch(
    '/periods/:id',
    options.requirePermission('payroll:periods:update'),
    handler((req, tenant, actor) => {
      const input = dates.extend({ expectedVersion: z.number().int().positive() }).parse(req.body);
      return repository.updatePeriod(
        tenant,
        actor,
        id.parse(req.params.id),
        input.expectedVersion,
        { startDate: input.startDate, endDate: input.endDate, paymentDate: input.paymentDate },
      );
    }, 'payroll.period.updated'),
  );
  routes.post(
    '/runs/:id/validate',
    options.requirePermission('payroll:runs:validate'),
    handler(
      (req, tenant, actor) =>
        repository.queueValidation(
          tenant,
          actor,
          id.parse(req.params.id),
          version.parse(req.body).expectedVersion,
        ),
      'payroll.run.validation-requested',
      202,
    ),
  );
  const readPreparation = options.requirePermission('payroll:results:read-sensitive');
  const writePreparation = options.requirePermission('payroll:runs:validate');
  routes.put('/runs/:id/preparation/:employeeId/rubrics', readPreparation, writePreparation,
    handler((req, tenant, actor) => {
      const input = version.extend({ rubrics: monthlyRubrics }).strict().parse(req.body);
      return repository.setMonthlyRubrics(tenant, actor, id.parse(req.params.id), id.parse(req.params.employeeId),
        input.expectedVersion, input.rubrics);
    }, 'payroll.rubrics.prepared'));
  routes.post('/periods/:id/preparation', readPreparation, writePreparation,
    options.requirePermission('payroll:runs:create'), handler((req, tenant, actor) => {
      const input = z.object({ employeeId: id.optional() }).strict().parse(req.body ?? {});
      return repository.prepareMonth(tenant, actor, id.parse(req.params.id), input.employeeId);
    }, 'payroll.preparation.loaded'));
  routes.post('/runs/:id/return-to-draft', options.requirePermission('payroll:approvals:approve'),
    handler((req, tenant, actor) => {
      const input = version.extend({ reason: z.string().trim().min(3).max(1000) }).strict().parse(req.body);
      return repository.returnToDraft(tenant, actor, id.parse(req.params.id), input.expectedVersion, input.reason);
    }, 'payroll.run.returned-to-draft'));
  routes.get('/runs/:id/preparation', readPreparation, handler((req, tenant) =>
    repository.getPreparation(tenant, id.parse(req.params.id))));
  routes.post('/runs/:id/preparation', readPreparation, writePreparation, handler((req, tenant, actor) =>
    repository.preparePayroll(tenant, actor, id.parse(req.params.id), version.parse(req.body).expectedVersion),
    'payroll.preparation.refreshed'));
  routes.post('/runs/:id/christmas', readPreparation, writePreparation, handler((req, tenant, actor) => {
    const { expectedVersion, percentage, foundation, ...entry } = individualChristmas.parse(req.body);
    return repository.applyChristmas(tenant, actor, id.parse(req.params.id),
      { expectedVersion, percentage, foundation, items: [entry] }, false);
  }, 'payroll.christmas.prepared'));
  routes.post('/runs/:id/christmas/batch', readPreparation, writePreparation, handler((req, tenant, actor) =>
    repository.applyChristmas(tenant, actor, id.parse(req.params.id), batchChristmas.parse(req.body), true),
    'payroll.christmas.batch-prepared'));
  for (const action of ['process', 'retry-failed'] as const)
    routes.post(
      `/runs/:id/${action}`,
      options.requirePermission(
        action === 'process' ? 'payroll:runs:process' : 'payroll:runs:retry',
      ),
      handler(
        (req, tenant, actor) =>
          repository.start(
            tenant,
            actor,
            id.parse(req.params.id),
            version.parse(req.body).expectedVersion,
            action === 'retry-failed',
          ),
        `payroll.run.${action}`,
        202,
      ),
    );
  for (const action of ['submit', 'approve', 'reject', 'close'] as const) {
    const permission =
      action === 'close' ? 'payroll:closing:execute' : `payroll:approvals:${action}`;
    routes.post(
      `/runs/:id/${action}`,
      options.requirePermission(permission),
      handler((req, tenant, actor) => {
        const input = version
          .extend({ reason: z.string().trim().min(1).max(1000).optional() })
          .parse(req.body);
        return repository.transition(
          tenant,
          actor,
          id.parse(req.params.id),
          input.expectedVersion,
          action,
          input.reason,
        );
      }, `payroll.run.${action}`),
    );
  }
  routes.post('/runs/:id/annul', options.requirePermission('payroll:closing:execute'),
    handler((req, tenant, actor) => {
      const input = version.extend({ reason: z.string().trim().min(1).max(1000) }).strict().parse(req.body);
      return repository.annul(tenant, actor, id.parse(req.params.id), input.expectedVersion, input.reason);
    }, 'payroll.run.annulled'));
  for (const resource of [
    'progress',
    'issues',
    'results',
    'summary',
    'closing',
    'annulment',
    'history',
    'payment-instructions',
  ] as const) {
    const permission = ['results', 'closing', 'annulment'].includes(resource)
      ? 'payroll:results:read-sensitive'
      : resource === 'payment-instructions'
        ? 'payroll:payments:read'
        : resource === 'history'
          ? 'payroll:history:read'
          : 'payroll:read';
    routes.get(
      `/runs/:id/${resource}`,
      options.requirePermission(permission),
      handler((req, tenant) => repository.query(tenant, id.parse(req.params.id), resource)),
    );
  }
  routes.get(
    '/runs/:id/results/:resultId',
    options.requirePermission('payroll:results:read-sensitive'),
    handler((req, tenant) =>
      repository.query(tenant, id.parse(req.params.id), 'result', id.parse(req.params.resultId)),
    ),
  );
  routes.get(
    '/runs/:id/results/:resultId/explanation',
    options.requirePermission('payroll:results:read-sensitive'),
    handler((req, tenant) =>
      repository.query(
        tenant,
        id.parse(req.params.id),
        'explanation',
        id.parse(req.params.resultId),
      ),
    ),
  );
  routes.post(
    '/runs/:id/payment-instructions',
    options.requirePermission('payroll:payments:prepare'),
    handler(
      (req, tenant, actor) =>
        repository.preparePayments(
          tenant,
          actor,
          id.parse(req.params.id),
          version.parse(req.body).expectedVersion,
        ),
      'payroll.payment-instructions.prepared',
    ),
  );
  routes.get(
    '/runs/:id/comparison',
    options.requirePermission('payroll:results:compare'),
    options.requirePermission('payroll:results:read-sensitive'),
    handler((req, tenant) =>
      repository.comparison(tenant, id.parse(req.params.id), id.parse(req.query.otherRunId)),
    ),
  );
  for (const type of ['summary', 'deductions', 'employer-costs'])
    routes.get(
      `/reports/${type}`,
      options.requirePermission('payroll:reports:read'),
      ...(type === 'summary' ? [] : [options.requirePermission('payroll:results:read-sensitive')]),
      handler((req, tenant) => repository.report(tenant, id.parse(req.query.periodId), type)),
    );
  routes.get(
    '/policies',
    options.requirePermission('payroll:policies:manage'),
    handler((_req, tenant, actor) => repository.policy(tenant, actor)),
  );
  routes.post(
    '/policies',
    options.requirePermission('payroll:policies:manage'),
    handler(
      (req, tenant, actor) =>
        repository.policy(
          tenant,
          actor,
          z
            .object({
              code: z.string().trim().min(1).max(100),
              requiredApprovals: z.number().int().min(1).max(5),
            })
            .strict()
            .parse(req.body),
        ),
      'payroll.policy.created',
      201,
    ),
  );
  for (const [path, runType] of [
    ['corrections', 'CORRECTION'],
    ['supplements', 'SUPPLEMENTARY'],
  ] as const)
    routes.post(
      `/runs/:id/${path}`,
      options.requirePermission('payroll:corrections:create'),
      handler(
        (req, tenant, actor) =>
          repository.createRun(
            tenant,
            actor,
            run.parse({ ...req.body, originalRunId: id.parse(req.params.id), runType }),
          ),
        'payroll.correction.created',
        201,
      ),
    );
  routes.post(
    '/irt/exports',
    options.requirePermission('payroll:export'),
    options.requirePermission('payroll:results:read-sensitive'),
    async (req, res, next) => {
      try {
        const companyId = req.tenant?.companyId;
        const actorUserId = req.user?.userId;
        if (!actorUserId || !companyId) throw new UnauthorizedError();
        const { month, model, mapIngombota } = z.object({
          month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
          model: z.enum(['DETAILED', 'SIMPLIFIED']),
          mapIngombota: z.boolean().default(false),
        }).strict().parse(req.body);
        const { buffer, count } = await exportIrt(companyId, month, model, mapIngombota);
        await options.audit.record({
          companyId, actorUserId, action: 'payroll.irt.exported', entityType: 'payroll',
          after: { month, model, mapIngombota, count },
        });
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename="irt-${month}-${model.toLowerCase()}.xlsx"`);
        res.send(buffer);
      } catch (error) {
        next(error);
      }
    },
  );
  routes.post(
    '/inss/exports',
    options.requirePermission('payroll:export'),
    options.requirePermission('payroll:results:read-sensitive'),
    async (req, res, next) => {
      try {
        const companyId = req.tenant?.companyId;
        const actorUserId = req.user?.userId;
        if (!actorUserId || !companyId) throw new UnauthorizedError();
        const { month } = z.object({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/) }).strict().parse(req.body);
        const { buffer, filename, count } = await exportInss(companyId, month);
        await options.audit.record({
          companyId, actorUserId, action: 'payroll.inss.exported', entityType: 'payroll', after: { month, count },
        });
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Content-Type', 'text/plain; charset=us-ascii');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        res.send(buffer);
      } catch (error) {
        next(error);
      }
    },
  );
  routes.post(
    '/bai/exports',
    options.requirePermission('payroll:export'),
    options.requirePermission('payroll:results:read-sensitive'),
    async (req, res, next) => {
      try {
        const companyId = req.tenant?.companyId;
        const actorUserId = req.user?.userId;
        if (!actorUserId || !companyId) throw new UnauthorizedError();
        const input = z.object({
          periodId: id,
          runIds: z.array(id).min(1).refine(values => new Set(values).size === values.length).optional(),
          paymentDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
          reference: z.string().trim().min(3).max(200),
        }).strict().parse(req.body);
        const { buffer, count } = await exportBai(companyId, input);
        await options.audit.record({
          companyId, actorUserId, action: 'payroll.bai.exported', entityType: 'payroll', entityId: input.periodId,
          after: { count },
        });
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Content-Type', 'application/vnd.ms-excel');
        res.setHeader('Content-Disposition', 'attachment; filename="bai-salarios.xls"');
        res.send(buffer);
      } catch (error) {
        next(error);
      }
    },
  );
  routes.post(
    '/employment-declarations',
    options.requirePermission('payroll:export'),
    options.requirePermission('payroll:results:read-sensitive'),
    async (req, res, next) => {
      try {
        const companyId = req.tenant?.companyId;
        const actorUserId = req.user?.userId;
        if (!actorUserId || !companyId) throw new UnauthorizedError();
        const { format, ...input } = z.object({
          employeeId: id,
          referenceMonth: z.string(),
          issueDate: z.string().optional(),
          location: z.string(),
          purpose: z.string(),
          signatoryName: z.string(),
          signatoryRole: z.string(),
          format: z.enum(declarationFormats),
        }).strict().parse(req.body);
        const document = await loadEmploymentDeclaration(companyId, input);
        const buffer = await renderEmploymentDeclaration(document, format);
        await options.audit.record({
          companyId, actorUserId, action: 'payroll.employment-declaration.generated', entityType: 'employee',
          entityId: input.employeeId, after: { referenceMonth: document.referenceMonth, issueDate: document.issueDate, format },
        });
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Content-Type', format === 'PDF' ? 'application/pdf'
          : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
        res.setHeader('Content-Disposition', `attachment; filename="declaracao-vinculo-laboral-${document.referenceMonth}.${format.toLowerCase()}"`);
        res.send(buffer);
      } catch (error) {
        next(error);
      }
    },
  );
  routes.post(
    '/exports',
    options.requirePermission('payroll:export'),
    options.requirePermission('payroll:results:read-sensitive'),
    handler(
      (req, tenant, actor) => {
        const input = z
          .object({
            runId: id,
            format: z.enum(['PDF', 'XLSX']),
            idempotencyKey: z.string().min(1).max(100),
            fitToOnePage: z.boolean().default(false),
          })
          .strict()
          .parse(req.body);
        return repository.requestExport(
          tenant,
          actor,
          input.runId,
          input.format,
          input.idempotencyKey,
          input.fitToOnePage,
        );
      },
      'payroll.export.requested',
      202,
    ),
  );
  routes.get(
    '/exports/:id/download',
    options.requirePermission('payroll:export'),
    options.requirePermission('payroll:results:read-sensitive'),
    async (req, res, next) => {
      try {
        if (!req.user?.userId || !req.tenant?.companyId) throw new UnauthorizedError();
        const result = await repository.downloadExport(
          req.tenant.companyId,
          id.parse(req.params.id),
        );
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader(
          'Content-Type',
          result.format === 'PDF'
            ? 'application/pdf'
            : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        );
        res.setHeader(
          'Content-Disposition',
          `attachment; filename="payroll.${result.format === 'PDF' ? 'pdf' : 'xlsx'}"`,
        );
        res.send(result.buffer);
      } catch (error) {
        next(error);
      }
    },
  );
  return { routes };
}
