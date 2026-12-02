import { Op, Transaction } from 'sequelize';
import { ForbiddenError } from '../../../../../shared/errors/app.error';
import { RoleModel } from '../../../../user/infrastructure/persistence/models/role.model';
import { CompanyMemberModel } from '../models/company-member.model';

async function findSystemCompanyRole(companyId: number, actor: number, roles: string[], transaction: Transaction, lock = false) {
  const member = await CompanyMemberModel.findOne({
    where: { companyId, userId: actor, status: 'ACTIVE' }, transaction,
    ...(lock && { lock: transaction.LOCK.UPDATE }),
  });
  return member && await RoleModel.findOne({
    where: { id: member.roleId, name: { [Op.in]: roles }, isSystem: true, companyId: null },
    transaction,
  });
}

export async function assertCompanyAdministrator(companyId: number, actor: number, transaction: Transaction) {
  const role = await findSystemCompanyRole(companyId, actor, ['ADMIN', 'SUPER_ADMIN'], transaction, true);
  if (!role) throw new ForbiddenError('A operação exige administrador da empresa.');
}

export async function assertCompanyAssistantRole(companyId: number, actor: number, transaction: Transaction) {
  const role = await findSystemCompanyRole(companyId, actor, ['ADMIN', 'SUPER_ADMIN', 'TENANT_HR'], transaction);
  if (!role) throw new ForbiddenError('O assistente empresarial exige um perfil de administração ou RH da empresa.');
}
