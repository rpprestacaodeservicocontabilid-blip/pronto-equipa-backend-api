import { Request, RequestHandler, Router } from 'express';
import { z } from 'zod';
import { AuditRecorderPort } from '../../../audit/application/ports/audit-recorder.port';
import { absenceEffects, absencePolicies, absenceQualifications } from '../../domain/absence';
import { AbsenceRecordInput, SequelizeAbsenceRepository } from '../../infrastructure/persistence/repositories/sequelize-absence.repository';

const uuid = z.uuid();
const version = z.number().int().positive();
const fields = {
  reason: z.string().trim().min(1).max(1000),
  startDate: z.iso.date(),
  endDate: z.iso.date(),
  duration: z.union([z.string(), z.number()]).transform(String),
  unit: z.enum(['DAYS', 'HOURS']),
  qualification: z.enum(absenceQualifications),
  effect: z.enum(absenceEffects).optional(),
  attachmentIds: z.array(uuid).max(30).default([]).transform(ids => [...new Set(ids)]),
};
const create = z.object({ ...fields, employeeId: uuid }).strict();
const update = z.object({ ...fields, expectedVersion: version }).strict();
const decision = z.object({ expectedVersion: version, status: z.enum(['APPROVED', 'REJECTED', 'CANCELLED']) }).strict();
const financialEffect = z.object({ expectedVersion: version, effect: z.enum(absenceEffects) }).strict();
const baseReview = { expectedVersion: version, foundation: z.string().trim().min(10).max(1000) };
const component = z.string().trim().regex(/^[A-Za-z0-9_-]{1,60}$/).transform(code => code.toUpperCase()).optional();
const review = z.discriminatedUnion('effect', [
  z.object({ ...baseReview, effect: z.literal('NO_LOSS') }).strict(),
  z.object({ ...baseReview, effect: z.literal('LOSS'),
    weeklyMinutes: z.number().int().min(1).max(3240), dailyMinutes: z.number().int().min(1).max(1440),
    workingDays: z.number().int().min(1).max(31).optional(),
    mealPolicy: z.enum(absencePolicies), transportPolicy: z.enum(absencePolicies),
    mealComponentCode: component, transportComponentCode: component,
  }).strict(),
]);
const listing = z.object({ employeeId: uuid.optional(), page: z.coerce.number().int().min(1).max(100000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(25) });

export function createAbsenceRoutes(
  guard: (permission: string) => RequestHandler,
  audit: AuditRecorderPort,
  repository = new SequelizeAbsenceRepository(),
) {
  const router = Router();
  const context = (req: Request) => ({ companyId: req.tenant!.companyId, actor: req.user!.userId });
  const entry = async (req: Request, action: string, entityId: string, after: Record<string, unknown>) => {
    const { companyId, actor } = context(req);
    await audit.record({ companyId, actorUserId: actor, action, entityType: 'attendance_absence',
      entityId, after });
  };
  const save = async (req: Request, data: AbsenceRecordInput, employeeId: string | null,
    existing?: { id: string; version: number }) => {
    const { companyId, actor } = context(req);
    const row = await repository.save(companyId, actor, employeeId, data, existing);
    await entry(req, existing ? 'attendance.absence_updated' : 'attendance.absence_created',
      row.id, { version: row.version, status: row.status, effect: row.effect });
    return row;
  };
  router.get('/', guard('attendance.absences.read'), async (req, res) => {
    const data = await repository.list(context(req).companyId, listing.parse(req.query));
    res.json({ success: true, data });
  });
  router.get('/alerts/:employeeId', guard('attendance.absences.read'), async (req, res) => {
    const data = await repository.alerts(context(req).companyId, uuid.parse(req.params.employeeId));
    res.json({ success: true, data });
  });
  router.get('/:id', guard('attendance.absences.read'), async (req, res) => {
    const data = await repository.history(context(req).companyId, uuid.parse(req.params.id));
    res.json({ success: true, data });
  });
  router.post('/', guard('attendance.absences.manage'), async (req, res) => {
    const { employeeId, ...fields } = create.parse(req.body);
    const data = await save(req, fields, employeeId);
    res.status(201).json({ success: true, data });
  });
  router.put('/:id', guard('attendance.absences.manage'), async (req, res) => {
    const { expectedVersion, ...fields } = update.parse(req.body);
    const data = await save(req, fields, null, { id: uuid.parse(req.params.id), version: expectedVersion });
    res.json({ success: true, data });
  });
  router.post('/:id/decisions', guard('attendance.absences.decide'), async (req, res) => {
    const { companyId, actor } = context(req);
    const { expectedVersion, status } = decision.parse(req.body);
    const data = await repository.decide(companyId, actor, uuid.parse(req.params.id), expectedVersion, status);
    await entry(req, 'attendance.absence_decided', data.id, { version: data.version, status: data.status });
    res.json({ success: true, data });
  });
  router.post('/:id/conferences', guard('attendance.absences.confer'), async (req, res) => {
    const { companyId, actor } = context(req);
    const { expectedVersion, ...terms } = review.parse(req.body);
    const id = uuid.parse(req.params.id);
    const data = await repository.confirm(companyId, actor, id, expectedVersion, terms);
    await entry(req, 'attendance.absence_conferred', id, { conferenceId: data.id, version: data.version, effect: data.effect });
    res.status(201).json({ success: true, data });
  });
  router.patch('/:id/effect', guard('attendance.absences.confer'), async (req, res) => {
    const { companyId, actor } = context(req);
    const { expectedVersion, effect } = financialEffect.parse(req.body);
    const data = await repository.setEffect(companyId, actor, uuid.parse(req.params.id), expectedVersion, effect);
    if (data.version !== expectedVersion)
      await entry(req, 'attendance.absence_effect_set', data.id, { version: data.version, effect });
    res.json({ success: true, data });
  });
  return router;
}
