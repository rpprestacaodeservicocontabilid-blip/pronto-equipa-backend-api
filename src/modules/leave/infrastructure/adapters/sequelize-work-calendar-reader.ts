import { Op } from 'sequelize';
import { OrganizationRecordModel } from '../../../organization/infrastructure/persistence/models/organization-record.model';
import { WorkCalendarReader } from '../../application/ports/work-calendar-reader.port';
import { withLeaveTenant } from '../persistence/leave-tenant-transaction';
import { eachDate, LeavePeriod } from '../../domain/value-objects/leave-period.vo';
import {
  CalendarDayType,
  DEFAULT_WORK_CALENDAR,
  WorkCalendar,
} from '../../domain/services/leave-days-calculator.service';

/**
 * Adaptador do calendário laboral (módulo `organization`).
 *
 * Fonte: registos `WORK_CALENDAR` activos e os seus filhos
 * `CALENDAR_EXCEPTION` (feriados/descansos/dias úteis especiais).
 *
 * Fallbacks:
 *   - sem calendário activo no intervalo → semana-padrão
 *     segunda..sexta (`DEFAULT_WORK_CALENDAR`);
 *   - `dayType` `HOLIDAY`/`REST_DAY`/`SPECIAL` → não útil;
 *     `WORKING_DAY` → útil (excepção com precedência).
 *
 * O `scope.establishmentId` escolhe o calendário do
 * estabelecimento (RF-035); `departmentId` é ignorado porque os
 * calendários organizacionais não têm escopo de departamento.
 */
export class SequelizeWorkCalendarReader implements WorkCalendarReader {
  async getCalendar(
    companyId: number,
    startDate: string,
    endDate: string,
    scope?: { departmentId?: number | null; establishmentId?: string | null },
  ): Promise<WorkCalendar> {
    LeavePeriod.create(startDate, endDate);
    return withLeaveTenant(companyId, async transaction => {
      const rows = await OrganizationRecordModel.findAll({
        where: {
          companyId,
          type: 'WORK_CALENDAR',
          status: 'ACTIVE',
        },
        order: [['effectiveFrom', 'DESC'], ['id', 'ASC']],
        transaction,
      });

      // Activos no intervalo (effectiveFrom ≤ fim E effectiveTo ≥ início).
      const covering = rows.filter((row) => {
        const from = row.effectiveFrom ? String(row.effectiveFrom).slice(0, 10) : null;
        const to = row.effectiveTo ? String(row.effectiveTo).slice(0, 10) : null;
        if (row.data.establishmentId && row.data.establishmentId !== scope?.establishmentId) return false;
        if (from && from > endDate) return false;
        if (to && to < startDate) return false;
        return true;
      });

      if (covering.length === 0) return { ...DEFAULT_WORK_CALENDAR, exceptions: {} };

      const activeOn = (calendar: OrganizationRecordModel, date: string) =>
        (!calendar.effectiveFrom || calendar.effectiveFrom <= date) &&
        (!calendar.effectiveTo || calendar.effectiveTo >= date);
      const scoped = covering.filter(row => row.data.establishmentId);
      const companyCalendars = covering.filter(row => !row.data.establishmentId);
      const calendarByDate = new Map(eachDate(startDate, endDate).map(date => [date,
        scoped.find(row => activeOn(row, date)) ?? companyCalendars.find(row => activeOn(row, date)),
      ]));
      const workingWeekdays = readWorkingWeekdays(calendarByDate.get(startDate)?.data);

      const exceptions: Record<string, CalendarDayType> = {};
      const scheduledWeekdayOverrides: Record<string, boolean> = {};
      const weekByCalendar = new Map(covering.map(calendar => [calendar.id, readWorkingWeekdays(calendar.data)]));
      for (const [date, calendar] of calendarByDate) {
        const week = calendar ? weekByCalendar.get(calendar.id)! : DEFAULT_WORK_CALENDAR.workingWeekdays;
        const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
        const scheduled = week.includes(weekday);
        if (scheduled !== workingWeekdays.includes(weekday)) {
          scheduledWeekdayOverrides[date] = scheduled;
          exceptions[date] = scheduled ? 'WORKING_DAY' : 'NON_WORKING_DAY';
        }
      }
      const exceptionRows = await OrganizationRecordModel.findAll({
        where: {
          companyId,
          type: 'CALENDAR_EXCEPTION',
          status: 'ACTIVE',
          parentId: { [Op.in]: covering.map(row => row.id) },
          effectiveFrom: { [Op.lte]: endDate },
          [Op.or]: [{ effectiveTo: null, effectiveFrom: { [Op.between]: [startDate, endDate] } },
            { effectiveTo: { [Op.gte]: startDate } }],
        },
        order: [['effectiveFrom', 'ASC'], ['id', 'ASC']],
        transaction,
      });

      const holidays = new Set<string>();
      for (const row of exceptionRows) {
        const from = String(row.effectiveFrom).slice(0, 10);
        const to = row.effectiveTo ? String(row.effectiveTo).slice(0, 10) : from;
        const dayType = mapDayType((row.data as { dayType?: string } | null)?.dayType);
        for (const date of eachDateInRange(from, to, startDate, endDate)) {
          if (calendarByDate.get(date)?.id !== row.parentId || holidays.has(date)) continue;
          exceptions[date] = dayType;
          if (row.data.dayType === 'HOLIDAY') holidays.add(date);
        }
      }

      return { workingWeekdays, exceptions, scheduledWeekdayOverrides };
    });
  }
}

const mapDayType = (dayType: string | undefined): CalendarDayType => {
  switch (dayType) {
    case 'WORKING_DAY':
      return 'WORKING_DAY';
    case 'HOLIDAY':
    case 'REST_DAY':
    case 'SPECIAL':
    default:
      return 'NON_WORKING_DAY';
  }
};

const readWorkingWeekdays = (data: unknown): number[] => {
  const weekdays = (data as { workingWeekdays?: unknown } | null)?.workingWeekdays;
  if (Array.isArray(weekdays)) {
    const valid = weekdays
      .filter((day): day is number => Number.isInteger(day) && day >= 0 && day <= 7)
      .map(day => day % 7)
      .sort((a, b) => a - b);
    if (valid.length > 0) return valid;
  }
  return [...DEFAULT_WORK_CALENDAR.workingWeekdays];
};

/** Datas da excepção intersectadas com o intervalo pedido. */
const eachDateInRange = (
  from: string,
  to: string,
  rangeStart: string,
  rangeEnd: string,
): string[] => {
  const start = from > rangeStart ? from : rangeStart;
  const end = to < rangeEnd ? to : rangeEnd;
  const dates: string[] = [];
  if (start > end) return dates;

  let cursor = new Date(`${start}T00:00:00.000Z`);
  const last = new Date(`${end}T00:00:00.000Z`);
  while (cursor.getTime() <= last.getTime()) {
    dates.push(cursor.toISOString().slice(0, 10));
    cursor = new Date(cursor.getTime() + 86_400_000);
  }
  return dates;
};
