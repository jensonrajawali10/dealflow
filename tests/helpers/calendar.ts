import { Calendar } from '../../src/prices/calendar';

/** Every Monday-to-Friday between two dates, inclusive, except the given holidays. */
export function weekdayCalendar(from: string, to: string, holidays: string[] = []): Calendar {
  const closed = new Set(holidays);
  const dates: string[] = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += 86_400_000) {
    const d = new Date(t);
    const day = d.toISOString().slice(0, 10);
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6 && !closed.has(day)) dates.push(day);
  }
  return Calendar.fromDates(dates);
}
