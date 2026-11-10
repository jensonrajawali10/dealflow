import type { Group } from '../../core/types';
import type { PortfolioDay } from '../../scoring/portfolio';
import { formatDay, formatPercent, formatPoints, headlineStats } from '../display';
import type { PersonStatsView } from '../queries';
import styles from '../site.module.css';

type Tile = { label: string; value: string; unit?: string };

const NOT_ENOUGH = 'Not enough scored calls yet';

/**
 * The person's headline stats, then the secondary stats line (spec 4.5). The CAGR and gap only show for a portfolio
 * spanning at least a year; a shorter one shows total returns so far (ruling R7a).
 */
export function StatTiles({
  stats,
  portfolio,
  group,
}: {
  stats: PersonStatsView | null;
  portfolio: PortfolioDay[];
  group: Group;
}) {
  const headline = headlineStats(stats, portfolio);
  if (headline.kind === 'none' || stats === null) {
    return (
      <div className={styles.empty}>
        <p className={styles.emptyTitle}>{NOT_ENOUGH}</p>
        <p className={styles.muted}>Stats appear here once their calls can be scored under the published rules.</p>
      </div>
    );
  }

  const hitRate = stats.hitRate === null ? null : formatPercent(stats.hitRate, { signed: false });
  const closedCalls = `${Math.round((stats.hitRate ?? 0) * stats.closedScored)} of ${stats.closedScored} closed calls`;
  const tiles: Tile[] = [];
  const more: [string, string][] = [];
  let note: string | null = null;

  if (headline.kind === 'cagr') {
    tiles.push(
      { label: 'CAGR following their calls', value: formatPercent(headline.cagr), unit: 'a year' },
      { label: 'S&P 500 CAGR, same dates', value: formatPercent(headline.benchmarkCagr), unit: 'a year' },
      { label: 'Gap', value: formatPoints(headline.gap), unit: 'a year' },
    );
    note = `Yearly rates from ${formatDay(headline.from)} to ${formatDay(headline.to)}, starting with $10,000.`;
    if (headline.inverseGap !== null) {
      more.push(['If you’d done the opposite', `${formatPoints(headline.inverseGap)} a year against the S&P 500`]);
    }
  } else if (headline.kind === 'total') {
    tiles.push(
      { label: 'Return following their calls', value: formatPercent(headline.total), unit: 'so far' },
      { label: 'S&P 500, same dates', value: formatPercent(headline.benchmarkTotal), unit: 'so far' },
    );
    const span = `${formatDay(headline.from)} to ${formatDay(headline.to)}`;
    note =
      headline.reason === 'short'
        ? `Less than a year of calls (${span}), so these are total returns so far, not yearly rates.`
        : `Growth rate not available yet (${span}), so these are total returns so far.`;
    more.push(['If you’d done the opposite', `${formatPercent(headline.inverseTotal)} so far`]);
  } else {
    tiles.push(hitRate === null ? { label: 'Hit rate', value: NOT_ENOUGH } : { label: 'Hit rate', value: hitRate, unit: closedCalls });
    if (group === 'ceo') tiles.push({ label: 'Deadlines moved', value: String(stats.deadlinesMoved) });
  }

  if (headline.kind !== 'hitRate') {
    more.push(['Hit rate', hitRate === null ? NOT_ENOUGH.toLowerCase() : `${hitRate} (${closedCalls})`]);
  }
  if (stats.avgMissPct !== null) more.push(['Average miss on targets', formatPercent(stats.avgMissPct, { signed: false })]);
  if (stats.scorableShare !== null) {
    more.push([
      'Scorable share',
      `${formatPercent(stats.scorableShare, { signed: false })} (${stats.scorableCalls} of ${stats.allCalls} calls)`,
    ]);
  }
  if (stats.deadlinesMoved > 0 && group !== 'ceo') more.push(['Deadlines moved', String(stats.deadlinesMoved)]);

  return (
    <>
      <ul className={styles.tiles} aria-label="Headline stats">
        {tiles.map((t) => (
          <li key={t.label} className={styles.tile}>
            <span className={styles.tileLabel}>{t.label}</span>
            <span className={t.value === NOT_ENOUGH ? styles.tileText : styles.tileValue}>{t.value}</span>
            {t.unit && <span className={styles.tileUnit}>{t.unit}</span>}
          </li>
        ))}
      </ul>
      {note && <p className={styles.note}>{note}</p>}
      {more.length > 0 && (
        <ul className={styles.more} aria-label="More stats">
          {more.map(([label, value]) => (
            <li key={label}>
              <span className={styles.moreLabel}>{label}:</span> {value}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
