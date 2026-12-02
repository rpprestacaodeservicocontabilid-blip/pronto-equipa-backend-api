import { Request, RequestHandler, Router } from 'express';
import { z } from 'zod';
import { UnauthorizedError } from '../../../shared/errors/app.error';
import { renderFormalDocument } from '../../../shared/infrastructure/documents/formal-document';
import { AuditRecorderPort } from '../../audit/application/ports/audit-recorder.port';
import {
  archiveSchema, communicationSchema, decisionSchema, documentKinds, interviewNoteSchema, interviewSchema,
  openSchema, preparationSchema, summonsSchema,
} from '../domain/disciplinary-case';
import { SequelizeDisciplinaryCases } from '../infrastructure/sequelize-disciplinary-cases';

const id = z.string().uuid();
const expectedVersion = z.number().int().positive();
const format = z.enum(['DOCX', 'PDF']);
const permissions = { read: 'disciplinary:read', manage: 'disciplinary:manage', decide: 'disciplinary:decide' } as const;

export function createDisciplinaryRoutes(options: {
  requirePermission: (permission: string) => RequestHandler;
  audit: AuditRecorderPort;
}, service = new SequelizeDisciplinaryCases()) {
  const routes = Router();
  const tenant = (req: Request) => {
    if (!req.tenant?.companyId || !req.user?.userId) throw new UnauthorizedError();
    return { companyId: req.tenant.companyId, actor: req.user.userId };
  };
  const endpoint = (operation: (req: Request, companyId: number, actor: number) => Promise<unknown>,
    action?: string, status = 200): RequestHandler => async (req, res, next) => {
    try {
      const { companyId, actor } = tenant(req);
      const data = await operation(req, companyId, actor);
      if (action) {
        const changed = data as { id: string; version?: number; caseVersion?: number; status?: string; kind?: string };
        await options.audit.record({
          companyId, actorUserId: actor, action: `disciplinary.${action}`, entityType: 'disciplinary_case',
          entityId: req.params.id ?? changed.id,
          before: changed.version && changed.version > 1 ? { version: changed.version - 1 } : undefined,
          after: action === 'document-captured' ? { documentId: changed.id, kind: changed.kind, caseVersion: changed.caseVersion }
            : { status: changed.status, version: changed.version },
        });
      }
      res.setHeader('Cache-Control', 'no-store');
      res.status(status).json({ success: true, data });
    } catch (error) {
      next(error);
    }
  };
  const read = options.requirePermission(permissions.read);
  const manage = options.requirePermission(permissions.manage);
  const decide = options.requirePermission(permissions.decide);

  routes.get('/', read, endpoint((req, company) => {
    const query = z.object({ page: z.coerce.number().int().positive().max(10000).default(1),
      limit: z.coerce.number().int().min(1).max(100).default(25), employeeId: id.optional() }).parse(req.query);
    return service.list(company, query.page, query.limit, query.employeeId);
  }));
  routes.get('/:id', read, endpoint((req, company) => service.get(company, id.parse(req.params.id))));
  routes.get('/:id/revisions', read, endpoint((req, company) => {
    const { page, limit } = z.object({ page: z.coerce.number().int().min(1).max(10000).default(1),
      limit: z.coerce.number().int().min(1).max(100).default(25) }).strict().parse(req.query);
    return service.revisions(company, id.parse(req.params.id), page, limit);
  }));
  routes.post('/', manage, endpoint((req, company, actor) => service.open(company, actor, openSchema.parse(req.body)), 'opened', 201));
  routes.put('/:id', manage, endpoint((req, company, actor) => {
    const { expectedVersion: version, ...input } = preparationSchema.extend({ expectedVersion }).parse(req.body);
    return service.edit(company, actor, id.parse(req.params.id), version, input);
  }, 'prepared'));
  routes.post('/:id/deliver', manage, endpoint((req, company, actor) => {
    const { expectedVersion: version, ...input } = summonsSchema.extend({ expectedVersion, vacationConfirmed: z.literal(true) }).parse(req.body);
    return service.deliver(company, actor, id.parse(req.params.id), version, input);
  }, 'summons-delivered'));
  routes.post('/:id/interview-notes', manage, endpoint((req, company, actor) => {
    const { expectedVersion: version, ...input } = interviewNoteSchema.extend({ expectedVersion }).parse(req.body);
    return service.interviewNote(company, actor, id.parse(req.params.id), version, input);
  }, 'interview-note-recorded'));
  routes.post('/:id/interview', manage, endpoint((req, company, actor) => {
    const { expectedVersion: version, ...input } = interviewSchema.extend({ expectedVersion }).parse(req.body);
    return service.interview(company, actor, id.parse(req.params.id), version, input);
  }, 'interview-recorded'));
  routes.post('/:id/decision', decide, endpoint((req, company, actor) => {
    const { expectedVersion: version, ...input } = decisionSchema.extend({ expectedVersion }).parse(req.body);
    return service.decide(company, actor, id.parse(req.params.id), version, input);
  }, 'decision-recorded'));
  routes.post('/:id/communication', manage, endpoint((req, company, actor) => {
    const { expectedVersion: version, ...input } = communicationSchema.extend({ expectedVersion }).parse(req.body);
    return service.communicate(company, actor, id.parse(req.params.id), version, input);
  }, 'communication-completed'));
  routes.post('/:id/archive', manage, endpoint((req, company, actor) => {
    const { expectedVersion: version, reason } = archiveSchema.extend({ expectedVersion }).parse(req.body);
    return service.archive(company, actor, id.parse(req.params.id), version, reason);
  }, 'archived'));
  routes.post('/:id/documents', manage, endpoint((req, company, actor) => {
    const input = z.object({ expectedVersion, kind: z.enum(documentKinds) }).strict().parse(req.body);
    return service.captureDocument(company, actor, id.parse(req.params.id), input.expectedVersion, input.kind);
  }, 'document-captured', 201));
  routes.get('/:id/documents/:documentId', read, async (req, res, next) => {
    try {
      const { companyId } = tenant(req);
      const output = format.parse(req.query.format);
      const document = await service.document(companyId, id.parse(req.params.id), id.parse(req.params.documentId));
      const buffer = await renderFormalDocument(document.snapshot, output);
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Type', output === 'PDF' ? 'application/pdf'
        : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
      res.setHeader('Content-Disposition', `attachment; filename="disciplinar-${document.kind.toLowerCase()}.${output.toLowerCase()}"`);
      res.send(buffer);
    } catch (error) {
      next(error);
    }
  });
  return routes;
}
