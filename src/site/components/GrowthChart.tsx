import type { PortfolioDay } from '../../scoring/portfolio';
import { PORTFOLIO_START, formatDay, formatMoney } from '../display';
import styles from '../site.module.css';
import { dayTime, domainOf, linePath, thin, ticks, xAt, yAt } from './chart';

const MAX_POINTS = 400;

/** Growth of $10,000: the follow-the-calls portfolio against the S&P 500 over the same days, as stored by the scorer. */
export function GrowthChart({ days }: { days: PortfolioDay[] }) {
  if (days.length < 2) return null;
  const first = days[0];
  const last = days[days.length - 1];
  const shown = thin(days, MAX_POINTS);
  const from = dayTime(first.date);
  const to = dayTime(last.date);
  const domain = domainOf([PORTFOLIO_START, ...shown.flatMap((d) => [d.value, d.benchmarkValue])]);
  const line = (pick: (d: PortfolioDay) => number) =>
    linePath(shown.map((d) => ({ x: xAt(dayTime(d.date), from, to), y: yAt(pick(d), domain) })));
  const label =
    `Growth of $10,000 from ${formatDay(first.date)} to ${formatDay(last.date)}: ` +
    `following their calls ${formatMoney(last.value)}, the S&P 500 ${formatMoney(last.benchmarkValue)}`;

  return (
    <figure className={styles.chart}>
      <div className={styles.plot}>
        <svg viewBox="0 0 100 100" preserveAspectRatio="none" role="img" aria-label={label}>
          {ticks(domain).map((t) => (
            <line key={t} className={styles.grid} x1="0" x2="100" y1={yAt(t, domain)} y2={yAt(t, domain)} />
          ))}
          <path className={styles.lineBenchmark} d={line((d) => d.benchmarkValue)} />
          <path className={styles.linePortfolio} d={line((d) => d.value)} />
        </svg>
        {ticks(domain).map((t) => (
          <span key={t} className={styles.yLabel} style={{ top: `${yAt(t, domain)}%` }} aria-hidden="true">
            {formatMoney(t)}
          </span>
        ))}
      </div>
      <div className={styles.xAxis} aria-hidden="true">
        <span>{formatDay(first.date)}</span>
        <span>{formatDay(last.date)}</span>
      </div>
      <figcaption>
        <ul className={styles.legend}>
          <li>
            <span className={`${styles.swatch} ${styles.swatchPortfolio}`} />
            Following their calls: <strong>{formatMoney(last.value)}</strong>
          </li>
          <li>
            <span className={`${styles.swatch} ${styles.swatchBenchmark}`} />
            S&amp;P 500: <strong>{formatMoney(last.benchmarkValue)}</strong>
          </li>
        </ul>
      </figcaption>
    </figure>
  );
}
