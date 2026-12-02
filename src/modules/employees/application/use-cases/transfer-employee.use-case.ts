import { NotFoundError } from '../../../../shared/errors/app.error';
import { AuditRecorderPort } from '../../../audit/application/ports/audit-recorder.port';
import { EmployeeProfessionalChange, EmployeeRepository } from '../../domain/repositories/employee.repository';

export class TransferEmployeeUseCase {
  constructor(
    private readonly repository: EmployeeRepository,
    private readonly audit: AuditRecorderPort,
  ) {}

  async execute(input: EmployeeProfessionalChange) {
    const history = await this.repository.transfer(input);
    if (!history) throw new NotFoundError('Employee');

    await this.audit.record({
      companyId: input.companyId,
      actorUserId: input.actorUserId,
      action: 'employee.transferred',
      entityType: 'employee',
      entityId: input.employeeId,
      after: {
        departmentId: input.departmentId,
        jobTitle: input.jobTitle,
        jobCategory: input.jobCategory,
        historyId: history.id,
        salaryChanged: input.baseSalary != null,
        effectiveFrom: input.effectiveFrom.toISOString(),
      },
    });
    return history;
  }
}
