import { RecordStoreContext } from '../../../../shared/application/ports/record-store.port';
import { ConflictError } from '../../../../shared/errors/app.error';
import { resolveRecordTransaction } from '../../../../shared/infrastructure/persistence/sequelize-record-store';
import { EmployeeProfileSectionModel } from '../../../employees/infrastructure/persistence/models/employee-administration.model';
import {
  PayrollPaymentInstructionModel, PayrollPaymentOrderModel, PayrollPaymentReturnModel, PayrollPaymentTransactionModel,
} from '../../../payments/infrastructure/persistence/models/payment.models';
import { AO_2026_ENGINE } from '../../../payroll-engine/domain/rules/ao-2026';
import { assertCompanyAdministrator } from '../../../tenancy/infrastructure/persistence/readers/company-administrator';
import { CompanyModel } from '../../../tenancy/infrastructure/persistence/models/company.model';
import { PayrollClosingControlsPort } from '../../application/ports/payroll-persistence.port';
import { cents, money, signedCents } from '../../domain/payroll-result';
import { PayrollInstruction } from '../persistence/models/payroll-workflow.models';
import { RecordedPaymentMovement } from '../../../payments/infrastructure/persistence/models/recorded-payment.models';

const notSent = ['DRAFT', 'PENDING_APPROVAL', 'APPROVED'];
const unresolved = ['SUBMITTED', 'PROCESSING', 'SUBMISSION_UNKNOWN', 'RECONCILIATION_EXCEPTION'];
const settled = ['SETTLED', 'RECONCILED', 'RETURNED', 'PARTIALLY_SETTLED'];

export class SequelizePayrollClosingControls implements PayrollClosingControlsPort {
  async assertAdministrator(companyId: number, actor: number, context: RecordStoreContext) {
    await assertCompanyAdministrator(companyId, actor, resolveRecordTransaction(context)!);
  }

  async assertFiscalIdentity(companyId: number, employeeIds: string[], context: RecordStoreContext) {
    const transaction = resolveRecordTransaction(context)!;
    const company = await CompanyModel.findByPk(companyId, { attributes: ['nif'], transaction });
    if (!company?.nif?.trim()) throw new ConflictError('O fecho exige o NIF da empresa.');
    const records = await EmployeeProfileSectionModel.findAll({
      where: { companyId, employeeId: employeeIds, section: 'tax' }, transaction, lock: transaction.LOCK.UPDATE,
    });
    const complete = new Set(records.filter(record => {
      const data = record.content as { nif?: string; socialSecurityNumber?: string };
      return typeof data.nif === 'string' && data.nif.trim() &&
        typeof data.socialSecurityNumber === 'string' && data.socialSecurityNumber.trim();
    }).map(record => record.employeeId));
    const missing = employeeIds.filter(id => !complete.has(id));
    if (missing.length) throw new ConflictError(`Falta NIF ou INSS nos trabalhadores: ${missing.join(', ')}.`);
  }

  assertEngineVersion(version: string) {
    if (version !== AO_2026_ENGINE) throw new ConflictError('A versão do motor não é reconhecida para aprovação ou fecho.');
  }

  async reconcilePayments(companyId: number, resultIds: string[], context: RecordStoreContext) {
    const transaction = resolveRecordTransaction(context)!;
    const lock = transaction.LOCK.UPDATE;
    const instructions = await PayrollPaymentInstructionModel.findAll({
      where: { companyId, payrollResultId: resultIds }, transaction, lock,
    });
    const orders = instructions.length ? await PayrollPaymentOrderModel.findAll({
      where: { companyId, instructionId: instructions.map(row => row.get('id')) }, transaction, lock,
    }) : [];
    const movements = orders.length ? await PayrollPaymentTransactionModel.findAll({
      where: { companyId, orderId: orders.map(row => row.get('id')) }, transaction, lock,
    }) : [];
    if ([...instructions, ...orders, ...movements].some(row => unresolved.includes(String(row.get('status')))))
      throw new ConflictError('Reconcilie os pagamentos em curso ou pendentes de confirmação antes de anular.');
    const returns = movements.length ? await PayrollPaymentReturnModel.findAll({
      where: { companyId, transactionId: movements.map(row => row.get('id')) }, transaction, lock,
    }) : [];
    let gross = 0n, reversed = 0n;
    const recorded = await RecordedPaymentMovement.findAll({ where: { companyId, resultId: resultIds }, transaction, lock });
    const byResult = new Map<string, bigint>();
    for (const movement of recorded) {
      const amount = signedCents(String(movement.amount));
      byResult.set(movement.resultId, (byResult.get(movement.resultId) ?? 0n) + amount);
      if (amount > 0n) gross += amount;
      else reversed -= amount;
    }
    if ([...byResult.values()].some(amount => amount !== 0n))
      throw new ConflictError('Os pagamentos registados devem ter líquido zero após estornos.');
    for (const row of movements) {
      const reversals = returns.filter(entry => entry.get('transactionId') === row.get('id'));
      if (!row.get('settledAt')) {
        if (reversals.length || settled.includes(String(row.get('status'))))
          throw new ConflictError('Falta prova de liquidação ou estorno de um pagamento.');
        continue;
      }
      if (row.get('currency') !== 'AOA' || reversals.some(entry => entry.get('currency') !== row.get('currency')))
        throw new ConflictError('A moeda dos pagamentos ou estornos exige reconciliação.');
      const paid = cents(String(row.get('amount')));
      const returned = reversals.reduce((sum, entry) => sum + cents(String(entry.get('amount'))), 0n);
      if (paid !== returned) throw new ConflictError('Os pagamentos do processamento devem ter líquido zero após estornos.');
      gross += paid;
      reversed += returned;
    }
    if (orders.some(order => settled.includes(String(order.get('status'))) &&
        !movements.some(row => row.get('orderId') === order.get('id') && row.get('settledAt'))) ||
        instructions.some(instruction => settled.includes(String(instruction.get('status'))) &&
          !orders.some(order => order.get('instructionId') === instruction.get('id') &&
            movements.some(row => row.get('orderId') === order.get('id') && row.get('settledAt')))))
      throw new ConflictError('Falta prova do pagamento registado para esta folha.');
    const cancelled = instructions.filter(row => notSent.includes(String(row.get('status'))));
    for (const row of cancelled) await row.update({ status: 'CANCELLED' }, { transaction });
    for (const row of orders.filter(row => notSent.includes(String(row.get('status')))))
      await row.update({ status: 'CANCELLED' }, { transaction });
    await PayrollInstruction.update({ status: 'CANCELLED' }, {
      where: { companyId, status: 'PREPARED', key: resultIds }, transaction,
    });
    return { gross: money(gross), reversed: money(reversed), net: money(gross - reversed),
      recordedMovementIds: recorded.map(row => row.id),
      transactionIds: movements.map(row => row.get('id')), returnIds: returns.map(row => row.get('id')),
      cancelledInstructions: cancelled.map(row => row.get('id')) };
  }
}
