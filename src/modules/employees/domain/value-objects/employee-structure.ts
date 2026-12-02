export interface EmployeeStructure {
  organizationDepartmentId?: string | null;
  jobFunctionId?: string | null;
  costCenterId?: string | null;
  workEstablishmentId?: string | null;
}

export const employeeStructureTypes = {
  organizationDepartmentId: 'DEPARTMENT',
  jobFunctionId: 'JOB_FUNCTION',
  costCenterId: 'COST_CENTER',
  workEstablishmentId: 'ESTABLISHMENT',
} as const;
