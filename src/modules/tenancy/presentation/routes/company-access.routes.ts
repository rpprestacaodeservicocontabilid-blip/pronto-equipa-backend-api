import { Request, Router } from 'express';
import { z } from 'zod';
import { BadRequestError, UnauthorizedError } from '../../../../shared/errors/app.error';
import { CompanyAccessPreferences } from '../../application/ports/company-access-preferences.port';
import type { CompanyScopedRoutesOptions } from './company-scoped.routes';

const invitationId = z.string().uuid();
const positiveId = z.number().int().positive().max(4_294_967_295);
const newInvite = z.object({ email: z.string().trim().email().max(254), roleId: positiveId });
const activeCompany = z.object({ companyId: positiveId });
const page = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
});
const actor = (req: Request) => {
  if (!req.user?.userId) throw new UnauthorizedError();
  return req.user.userId;
};
const company = (req: Request) => {
  if (!req.tenant?.companyId) throw new BadRequestError('Contexto de empresa obrigatório.');
  return req.tenant.companyId;
};

export function createCompanyAccessRoutes(access: CompanyAccessPreferences) {
  const router = Router();
  router.get('/invitations', async (req, res) => {
    const { limit, offset } = page.parse(req.query);
    res.json({ success: true, data: await access.inbox(actor(req), limit, offset) });
  });
  router.post('/invitations/:id/accept', async (req, res) => {
    res.json({ success: true, data: await access.decide(invitationId.parse(req.params.id), actor(req), 'ACCEPTED') });
  });
  router.post('/invitations/:id/decline', async (req, res) => {
    res.json({ success: true, data: await access.decide(invitationId.parse(req.params.id), actor(req), 'DECLINED') });
  });
  router.get('/active', async (req, res) => {
    res.json({ success: true, data: { companyId: await access.getActiveCompany(actor(req)) } });
  });
  router.put('/active', async (req, res) => {
    const { companyId } = activeCompany.parse(req.body);
    res.json({ success: true, data: { companyId: await access.setActiveCompany(actor(req), companyId) } });
  });
  return router;
}

export function createCompanyInvitationRoutes(
  access: CompanyAccessPreferences,
  requirePermission: CompanyScopedRoutesOptions['requirePermission'],
) {
  const router = Router();
  const manage = requirePermission('company.members.manage');
  router.get('/invitations', manage, async (req, res) => {
    const { limit, offset } = page.parse(req.query);
    res.json({ success: true, data: await access.listInvitations(company(req), limit, offset) });
  });
  router.post('/invitations', manage, async (req, res) => {
    const body = newInvite.parse(req.body);
    const data = await access.invite(company(req), actor(req), body.email, body.roleId);
    res.status(201).json({ success: true, data });
  });
  router.post('/invitations/:id/revoke', manage, async (req, res) => {
    const data = await access.revoke(company(req), invitationId.parse(req.params.id), actor(req));
    res.json({ success: true, data });
  });
  return router;
}
