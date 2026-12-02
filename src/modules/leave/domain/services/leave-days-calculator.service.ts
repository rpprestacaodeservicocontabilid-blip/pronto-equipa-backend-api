import { ValidationError } from '../../../../shared/errors/app.error';
import { LeavePeriod, eachDate } from '../value-objects/leave-period.vo';

export type CalendarDayType = 'WORKING_DAY' | 'NON_WORKING_DAY';

export interface WorkCalendar {
  /** Segunda = 1, domingo = 7. O valor 0 é aceite nos calendários antigos. */
  workingWeekdays: number[];
  /** Alterações da semana laboral em datas nas quais muda o calendário em vigor. */
  scheduledWeekdayOverrides?: Record<string, boolean>;
  /** Excepções pontuais: feriados/dias de descanso/dias úteis especiais. */
  exceptions: Record<string, CalendarDayType>;
}

/** Calendar laboral por omissão: segunda a sexta-feira. */
export const DEFAULT_WORK_CALENDAR: WorkCalendar = {
  workingWeekdays: [1, 2, 3, 4, 5],
  exceptions: {},
};

/**
 * Calcula a duração útil de um período segundo o calendário
 * laboral (RN-016 / RF-039).
 *
 * - `exceptions` tem precedência sobre `workingWeekdays`;
 * - dias sem excepção usam o padrão da semana de trabalho;
 * - um período sem dias úteis é recusado (o pedido não teria
 *   duração calculável).
 */
export class LeaveDaysCalculator {
  constructor(private readonly calendar: WorkCalendar = DEFAULT_WORK_CALENDAR) {}

  countWorkingDays(startDate: string, endDate: string): number {
    const count = this.count(startDate, endDate, true);
    if (count === 0) throw new ValidationError('The selected period contains no working days.');
    return count;
  }

  suggestWorkingDays(startDate: string, endDate: string): number {
    return this.count(startDate, endDate, false);
  }

  private count(startDate: string, endDate: string, includeExtraWorkingDays: boolean): number {
    LeavePeriod.create(startDate, endDate);

    const workingWeekdays = new Set(this.calendar.workingWeekdays.map(day => day || 7));
    let count = 0;

    for (const date of eachDate(startDate, endDate)) {
      const exception = this.calendar.exceptions[date];
      const weekday = new Date(`${date}T00:00:00.000Z`).getUTCDay() || 7;
      const scheduled = this.calendar.scheduledWeekdayOverrides?.[date] ?? workingWeekdays.has(weekday);
      if (exception !== 'NON_WORKING_DAY' && (scheduled || (exception === 'WORKING_DAY' && includeExtraWorkingDays)))
        count += 1;
    }

    return count;
  }
}
