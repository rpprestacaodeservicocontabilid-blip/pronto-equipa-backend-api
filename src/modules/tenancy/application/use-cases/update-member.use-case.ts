import { BadRequestError, NotFoundError } from '../../../../shared/errors/app.error';
import { AuditRecorderPort } from '../../../audit/application/ports/audit-recorder.port';
import { CompanyMember } from '../../domain/entities/company-member';
import { CompanyMemberRepository } from '../../domain/repositories/company-member.repository';

export interface UpdateMemberInput {
  companyId: number;
  memberId: number;
  actorUserId: number;
  roleId?: number;
  status?: string;
  ipAddress?: string | null;
  userAgent?: string | null;
}

/**
 * Altera o papel ou o estado de um membro da empresa.
 *
 * A remoção é lógica (`REMOVED`) e mantém o registo para auditoria.
 * O repositório protege o último administrador durante a gravação.
 */
export class UpdateMemberUseCase {
  constructor(
    private readonly memberRepository: CompanyMemberRepository,
    private readonly audit: AuditRecorderPort,
  ) {}

  async execute(input: UpdateMemberInput) {
    const member = await this.memberRepository.findById(input.companyId, input.memberId);

    if (!member) {
      throw new NotFoundError('Company member');
    }

    const before = member.toPrimitives();

    if (input.roleId !== undefined && input.roleId !== member.roleId) {
      member.changeRole(input.roleId);
    }

    if (input.status !== undefined) {
      this.applyStatus(member, input.status);
    }

    const saved = await this.memberRepository.save(member);
    const after = saved.toPrimitives();

    await this.audit.record({
      companyId: input.companyId,
      actorUserId: input.actorUserId,
      action: 'company.member.updated',
      entityType: 'company_member',
      entityId: saved.id,
      before: before as unknown as Record<string, unknown>,
      after: after as unknown as Record<string, unknown>,
      ipAddress: input.ipAddress,
      userAgent: input.userAgent,
    });

    return after;
  }

  private applyStatus(member: CompanyMember, status: string): void {
    switch (status) {
      case 'ACTIVE':
        member.activate();
        break;
      case 'SUSPENDED':
        member.suspend();
        break;
      case 'REMOVED':
        member.remove();
        break;
      default:
        throw new BadRequestError('Invalid member status.');
    }
  }

}
