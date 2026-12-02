import { Op, Transaction } from 'sequelize';
import type { LeaveType } from '../../../domain/aggregates/leave-request.aggregate';
import { LeaveStatus } from '../../../domain/value-objects/leave-status.vo';
import { LeaveRequestModel } from '../models/leave-request.model';
import { LeaveRequestPeriodModel } from '../models/leave-request-period.model';

export async function findLeaveConflict(input: {
  companyId: number;
  employeeId: string;
  startDate: string;
  endDate: string;
  statuses: readonly LeaveStatus[];
  transaction: Transaction;
  excludeRequestId?: string;
  leaveType?: LeaveType;
}): Promise<string | null> {
  const { companyId, employeeId, startDate, endDate, statuses, transaction, excludeRequestId, leaveType } = input;
  const dates = { startDate: { [Op.lte]: endDate }, endDate: { [Op.gte]: startDate } };
  const requests = await LeaveRequestModel.findAll({
    where: { companyId, employeeId, ...dates, status: { [Op.in]: [...statuses] }, ...(leaveType && { leaveType }),
      ...(excludeRequestId ? { id: { [Op.ne]: excludeRequestId } } : {}) },
    attributes: ['id'],
    transaction,
  });
  if (!requests.length) return null;
  const period = await LeaveRequestPeriodModel.findOne({
    where: { companyId, ...dates, requestId: { [Op.in]: requests.map(request => request.id) } },
    attributes: ['requestId'],
    transaction,
  });
  return period?.requestId ?? null;
}
