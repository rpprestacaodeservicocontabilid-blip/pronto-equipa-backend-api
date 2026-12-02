import { LeaveRepository, LeaveReportQuery } from '../../domain/repositories/leave.repository';

/**
 * Caso de uso de RELATÓRIOS de férias: saldos por trabalhador e
 * dias gozados no período (RF-009/040/041).
 *
 * O saldo anual combina os movimentos de direito e ajuste
 * com os pedidos aprovados. O relatório de gozo usa o ledger.
 */
export class LeaveReportsUseCase {
  constructor(private readonly repository: LeaveRepository) {}

  /** Saldos paginados de todas as contas da empresa. */
  listBalances(companyId: number, query: { page: number; limit: number; employeeId?: string; year?: number }) {
    return this.repository.listBalances(companyId, query);
  }

  /** Σ de dias USAGE registados no intervalo — dias gozados. */
  getTakenDays(companyId: number, query: LeaveReportQuery): Promise<{ days: number }> {
    return this.repository.sumTakenDays(companyId, query).then((days) => ({ days }));
  }

  /** Saldo de uma conta específica (composições do ledger). */
  getBalance(companyId: number, accountId: string) {
    return this.repository.getBalance(companyId, accountId);
  }
}
