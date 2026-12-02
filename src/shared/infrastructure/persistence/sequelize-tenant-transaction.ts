import { QueryTypes, Transaction } from 'sequelize';
import { sequelize } from '../../../infra/database';

export function withTenantTransaction<T>(companyId: number, operation: (transaction: Transaction) => Promise<T>): Promise<T> {
  return sequelize.transaction(async transaction => {
    if (sequelize.getDialect() === 'postgres') {
      await sequelize.query("SELECT set_config('app.current_tenant', :companyId, true)", {
        replacements: { companyId: String(companyId) }, type: QueryTypes.SELECT, transaction,
      });
    }
    return operation(transaction);
  });
}
