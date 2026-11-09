import type { Verdict } from '../../core/types';
import { callHeadline, formatDay, formatLevel, formatMadeAt, verdictText } from '../display';
import { callDay, type AssetView, type CallView, type PricePoint } from '../queries';
import styles from '../site.module.css';
import { dayTime, domainOf, linePath, thin, ticks, xAt, yAt } from './chart';

const MAX_POINTS = 400;

type Shape = 'up' | 'down' | 'diamond' | 'dot';

/** Marker outlines in pixels, centered on the call's point. */
const SHAPES: Record<Shape, string> = {
  up: 'M0,-8L7,5L-7,5Z',
  down: 'M0,8L7,-5L-7,-5Z',
  diamond: 'M0,-8L7,0L0,8L-7,0Z',
  dot: 'M-5.5,0a5.5,5.5 0 1,0 11,0a5.5,5.5 0 1,0 -11,0',
};

const MARK_CLASS: Record<Verdict, string> = {
  right: styles.markRight,
  wrong: styles.markWrong,
  open: styles.markOpen,
  not_scorable: styles.markNeutral,
};

/** A thread's asset price (raw closes) with each call marked on the day it was made; a target also gets its level. */
export function ThreadChart({ asset, prices, calls }: { asset: AssetView; prices: PricePoint[]; calls: CallView[] }) {
  if (prices.length < 2) return <p className={styles.muted}>No price history for {asset.name} yet.</p>;
  const first = prices[0];
  const last = prices[prices.length - 1];
  const from = dayTime(first.date);
  const to = dayTime(last.date);
  const marks = calls.flatMap((view) => {
    const day = callDay(view.call);
    const close = closeOnOrBefore(prices, day);
    return close === null || day > last.date ? [] : [{ view, day, close }];
  });
  const targets = marks.filter((m) => m.view.call.type === 'target' && m.view.call.targetValue !== null);
  const shown = thin(prices, MAX_POINTS);
  const domain = domainOf([...shown.map((p) => p.close), ...targets.map((m) => m.view.call.targetValue!)]);
  const label =
    `${asset.name} price from ${formatDay(first.date)} to ${formatDay(last.date)}, ` +
    `with ${marks.length} ${marks.length === 1 ? 'call' : 'calls'} marked`;

  return (
    <figure className={styles.chart}>
      <div className={styles.plot}>
        <svg viewBox="0 0 100 100" preserveAspectRatio="none" role="img" aria-label={label}>
          {ticks(domain).map((t) => (
            <line key={t} className={styles.grid} x1="0" x2="100" y1={yAt(t, domain)} y2={yAt(t, domain)} />
          ))}
          <path
            className={styles.linePrice}
            d={linePath(shown.map((p) => ({ x: xAt(dayTime(p.date), from, to), y: yAt(p.close, domain) })))}
          />
          {targets.map(({ view, day }) => {
            const end = view.call.deadline && view.call.deadline < last.date ? view.call.deadline : last.date;
            const y = yAt(view.call.targetValue!, domain);
            return (
              <line
                key={view.call.id}
                className={styles.targetLine}
                x1={xAt(dayTime(day), from, to)}
                x2={xAt(dayTime(end), from, to)}
                y1={y}
                y2={y}
              />
            );
          })}
        </svg>
        <svg className={styles.overlay} aria-hidden="true">
          {marks.map(({ view, day, close }) => (
            <svg
              key={view.call.id}
              x={`${xAt(dayTime(day), from, to)}%`}
              y={`${yAt(close, domain)}%`}
              overflow="visible"
              className={MARK_CLASS[(view.reaffirms ?? view).verdict.verdict]}
            >
              <title>{`${callHeadline(view.call, asset)}, ${formatMadeAt(view.call.madeAt)}: ${verdictText((view.reaffirms ?? view).verdict)}`}</title>
              <path d={SHAPES[shapeOf(view)]} />
            </svg>
          ))}
        </svg>
        {ticks(domain).map((t) => (
          <span key={t} className={styles.yLabel} style={{ top: `${yAt(t, domain)}%` }} aria-hidden="true">
            {formatLevel(t)}
          </span>
        ))}
      </div>
      <div className={styles.xAxis} aria-hidden="true">
        <span>{formatDay(first.date)}</span>
        <span>{formatDay(last.date)}</span>
      </div>
      <figcaption>
        <ul className={styles.legend} aria-label="Chart key">
          <li>
            <MarkSample shape="up" /> Bullish
          </li>
          <li>
            <MarkSample shape="down" /> Bearish
          </li>
          <li>
            <MarkSample shape="diamond" /> Target
          </li>
          <li>
            <MarkSample shape="dot" /> Other
          </li>
          <li>
            <span className={`${styles.keyDot} ${styles.markRight}`} /> Right
          </li>
          <li>
            <span className={`${styles.keyDot} ${styles.markWrong}`} /> Wrong
          </li>
          <li>
            <span className={`${styles.keyDot} ${styles.markOpen}`} /> Open
          </li>
          <li>
            <span className={`${styles.keyDot} ${styles.markNeutral}`} /> Not scorable
          </li>
        </ul>
      </figcaption>
    </figure>
  );
}

function MarkSample({ shape }: { shape: Shape }) {
  return (
    <svg className={styles.keyShape} viewBox="-9 -9 18 18" aria-hidden="true">
      <path d={SHAPES[shape]} />
    </svg>
  );
}

function shapeOf({ call: c }: CallView): Shape {
  if (c.type === 'target') return 'diamond';
  if (c.direction === 'bullish') return 'up';
  if (c.direction === 'bearish') return 'down';
  return 'dot';
}

/** The latest close on or before `day`, or null when the prices start after it. */
function closeOnOrBefore(prices: PricePoint[], day: string): number | null {
  let lo = 0;
  let hi = prices.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (prices[mid].date <= day) lo = mid + 1;
    else hi = mid;
  }
  return lo === 0 ? null : prices[lo - 1].close;
}
