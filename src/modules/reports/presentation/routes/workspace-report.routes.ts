import { Router, type Request, type RequestHandler } from 'express';
import { z } from 'zod';
import { UnauthorizedError } from '../../../../shared/errors/app.error';
import type { AuditRecorderPort } from '../../../audit/application/ports/audit-recorder.port';
import { payrollSelections } from '../../domain/workspace-analytics';
import { SequelizeWorkspaceReports, type WorkspaceReport } from '../../infrastructure/adapters/sequelize-workspace-reports';
import { workspaceReportPdf, workspaceReportXlsx } from '../../infrastructure/workspace-report-exports';

const common = {
  selection: z.enum(payrollSelections).default('CLOSED'),
  format: z.enum(['PDF', 'XLSX']).optional(),
};
const day = z.iso.date().refine(value => value >= '1000-01-01');
const annualQuery = z.object({ year: z.string().regex(/^[1-9]\d{3}$/), ...common }).strict();
const centerQuery = z.object({ from: day, to: day, ...common }).strict()
  .refine(query => query.from <= query.to, 'O início não pode ser posterior ao fim.');

export function createWorkspaceReportRoutes(options: {
  requirePermission: (permission: string) => RequestHandler; audit: AuditRecorderPort;
}, service = new SequelizeWorkspaceReports()) {
  const router = Router();
  const payroll = options.requirePermission('reports:payroll:read');
  const sensitive = options.requirePermission('reports:salary:read-sensitive');
  const create = options.requirePermission('reports:exports:create');
  const download = options.requirePermission('reports:exports:download');
  const exportAccess: RequestHandler = (req, res, next) => {
    if (req.query.format === undefined) return next();
    create(req, res, error => { if (error) next(error); else download(req, res, next); });
  };
  const handle = (read: (companyId: number, req: Request) =>
    Promise<{ report: WorkspaceReport; format?: 'PDF' | 'XLSX' }>): RequestHandler => async (req, res, next) => {
    try {
      if (!req.tenant?.companyId || !req.user?.userId) throw new UnauthorizedError();
      const { report, format } = await read(req.tenant.companyId, req);
      res.set('Cache-Control', 'private, no-store');
      if (!format) {
        res.json({ success: true, data: report });
        return;
      }
      const pdf = format === 'PDF';
      const content = pdf ? await workspaceReportPdf(report) : workspaceReportXlsx(report);
      const slug = report.kind === 'ANNUAL' ? `salarios-${report.year}` : 'custos-por-centro';
      await options.audit.record({ companyId: req.tenant.companyId, actorUserId: req.user.userId,
        action: 'reports.workspace-exported', entityType: 'report', entityId: slug,
        after: { format, period: report.period, selection: report.selection } });
      res.set('Content-Disposition', `attachment; filename="${slug}.${format.toLowerCase()}"`);
      res.set('X-Content-Type-Options', 'nosniff');
      res.type(pdf ? 'application/pdf' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').send(content);
    } catch (error) {
      next(error);
    }
  };
  router.get('/payroll/annual', payroll, sensitive, exportAccess, handle(async (companyId, req) => {
    const { year, selection, format } = annualQuery.parse(req.query);
    return { report: await service.annual(companyId, year, selection), format };
  }));
  router.get('/payroll/cost-centers', payroll, sensitive, exportAccess, handle(async (companyId, req) => {
    const { from, to, selection, format } = centerQuery.parse(req.query);
    return { report: await service.centers(companyId, { from, to }, selection), format };
  }));
  return router;
}
