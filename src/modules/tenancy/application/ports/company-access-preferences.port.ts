export type InvitationDecision = 'ACCEPTED' | 'DECLINED';

export interface CompanyInvitation {
  id: string;
  companyId: number;
  roleId: number;
  companyName?: string;
  roleName?: string;
  invitedBy: number;
  email: string;
  status: 'PENDING' | 'EXPIRED' | 'REVOKED' | InvitationDecision;
  expiresAt: Date;
  resolvedAt: Date | null;
  createdAt: Date;
}

export interface CompanyAccessPreferences {
  invite(companyId: number, actorId: number, email: string, roleId: number): Promise<CompanyInvitation>;
  listInvitations(companyId: number, limit: number, offset: number): Promise<CompanyInvitation[]>;
  inbox(userId: number, limit: number, offset: number): Promise<CompanyInvitation[]>;
  decide(id: string, userId: number, decision: InvitationDecision): Promise<CompanyInvitation>;
  revoke(companyId: number, id: string, actorId: number): Promise<CompanyInvitation>;
  getActiveCompany(userId: number): Promise<number | null>;
  setActiveCompany(userId: number, companyId: number): Promise<number>;
}
