// Helpers for the two server-rendered charts. A chart's lines are an SVG stretched over the plot box (viewBox 0..100,
// preserveAspectRatio none, strokes that don't scale), so it fills any width; labels and markers are placed by
// percent on top of it, so text and shapes keep their size on a phone.

export type Domain = { min: number; max: number };
export type Point = { x: number; y: number };

/** Lines and markers keep this far (percent) from the plot's left and right edges, so markers aren't cut off. */
const X_MIN = 1.5;
const X_MAX = 98.5;

/** At most `max` points, evenly spread, keeping the first and the last. */
export function thin<T>(points: T[], max: number): T[] {
  if (points.length <= max) return points;
  const step = (points.length - 1) / (max - 1);
  return Array.from({ length: max }, (_, i) => points[Math.round(i * step)]);
}

/** A y range around the values, with some room above and below. */
export function domainOf(values: number[], room = 0.08): Domain {
  const min = Math.min(...values);
  const max = Math.max(...values);
  const pad = (max - min) * room || Math.abs(max) * room || 1;
  return { min: min - pad, max: max + pad };
}

/** Round tick values inside the domain: steps of 1, 2, 2.5 or 5 times a power of ten. */
export function ticks(d: Domain, count = 4): number[] {
  const raw = (d.max - d.min) / count;
  const power = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * power).find((s) => s >= raw) ?? raw;
  const out: number[] = [];
  for (let t = Math.ceil(d.min / step) * step; t <= d.max; t += step) out.push(Number(t.toPrecision(12)));
  return out;
}

/** Milliseconds of a `YYYY-MM-DD` day, for placing it on a time axis. */
export function dayTime(day: string): number {
  return Date.parse(`${day}T00:00:00Z`);
}

/** Horizontal position in percent of a time between `from` and `to`. */
export function xAt(time: number, from: number, to: number): number {
  return to === from ? 50 : X_MIN + ((time - from) / (to - from)) * (X_MAX - X_MIN);
}

/** Vertical position in percent from the top. */
export function yAt(value: number, d: Domain): number {
  return 100 - ((value - d.min) / (d.max - d.min)) * 100;
}

/** An SVG path through the points (in the 0..100 plot space). */
export function linePath(points: Point[]): string {
  return points.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(2)},${p.y.toFixed(2)}`).join('');
}
