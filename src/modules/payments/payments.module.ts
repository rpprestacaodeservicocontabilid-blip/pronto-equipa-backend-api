import { SequelizePaymentPersistence } from './infrastructure/persistence/repositories/sequelize-payment-persistence';
import { SequelizePaymentSources } from './infrastructure/adapters/sequelize-payment-sources';
import { RequestHandler } from 'express';
import { AuditRecorderPort } from '../audit/application/ports/audit-recorder.port';
import { PaymentsApplicationService } from './application/use-cases/payments-application.service';
import { PaymentsController } from './presentation/controllers/payments.controller';
import { createPaymentsRoutes } from './presentation/routes/payments.routes';
import { PaymentProviderPort } from './application/ports/payment-provider.port';
import { PreparedPayrollInstructionsHandler } from './application/handlers/prepared-payroll-instructions.handler';
import { PaymentsOutboxRuntime } from './infrastructure/jobs/payments-outbox.runtime';
import { createRecordedPaymentRoutes } from './presentation/routes/recorded-payments.routes';
import { RecordedPayrollPayments } from './infrastructure/persistence/repositories/recorded-payroll-payments';
import type { TransactionalAuditPort } from '../audit/application/ports/audit-engine.ports';

export interface PaymentsModuleOptions {
  requirePermission: (permission: string) => RequestHandler;
  audit: AuditRecorderPort;
  transactionalAudit?: TransactionalAuditPort;
  /** Only real bank or payment adapters should be injected here. */
  providerAdapters?: readonly PaymentProviderPort[];
}

export function createPaymentsModule(options: PaymentsModuleOptions) {
  const service = new PaymentsApplicationService(
    options.audit,
    options.providerAdapters ?? [],
    new SequelizePaymentPersistence(),
    new SequelizePaymentSources(),
  );
  const controller = new PaymentsController(service);
  const preparedPayrollInstructionsHandler = new PreparedPayrollInstructionsHandler(service);
  const outboxRuntime = new PaymentsOutboxRuntime(preparedPayrollInstructionsHandler);
  const routes = createPaymentsRoutes(controller, options.requirePermission);
  routes.use('/recorded', createRecordedPaymentRoutes(new RecordedPayrollPayments(undefined, options.transactionalAudit), options.requirePermission));

  return {
    routes,
    service,
    preparedPayrollInstructionsHandler,
    outboxRuntime,
  };
}
