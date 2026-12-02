import { CronJob } from 'cron';
import { logger } from '../../../../config/logger';
import { CompanyModel } from '../../../tenancy/infrastructure/persistence/models/company.model';
import { SequelizeContractRepository } from '../persistence/repositories/sequelize-contract.repository';
import { businessDate, BUSINESS_TIME_ZONE } from '../../../../shared/utils/business-date';

export class ContractExpirationJob {
  static readonly timezone = BUSINESS_TIME_ZONE;
  private readonly repository = new SequelizeContractRepository();
  private readonly job = new CronJob(
    '0 0 2 * * *',
    () => {
      void this.run().catch((error: unknown) => {
        logger.error('[contracts] expiration alert job failed', { err: error });
      });
    },
    null,
    false,
    ContractExpirationJob.timezone,
  );

  start(): void {
    this.job.start();
  }

  stop(): void {
    this.job.stop();
  }

  nextRunAt(): string | null {
    return this.job.running ? this.job.nextDate().toISO() : null;
  }

  async run(
    asOfDate = businessDate(),
  ): Promise<number> {
    const companies = await CompanyModel.findAll({
      attributes: ['id'],
      where: { status: 'ACTIVE' },
    });
    let generated = 0;
    for (const company of companies) {
      generated += await this.repository.generateExpirationAlerts(company.id, asOfDate);
    }
    return generated;
  }
}
