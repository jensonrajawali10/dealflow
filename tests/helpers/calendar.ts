import { Calendar } from '../../src/prices/calendar';

/** Every Monday-to-Friday between two dates, inclusive. No holidays. */
export function weekdayCalendar(from: string, to: string): Calendar {
  const dates: string[] = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += 86_400_000) {
    const d = new Date(t);
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) dates.push(d.toISOString().slice(0, 10));
  }
  return Calendar.fromDates(dates);
}
