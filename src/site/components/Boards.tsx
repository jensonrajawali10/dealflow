import Link from 'next/link';
import { boardText, formatPercent, formatPoints, groupText, hitRateText, initials } from '../display';
import { BOARDS, type Board, type LeaderboardRow } from '../queries';
import styles from '../site.module.css';

/** Links to every board, the current one marked. */
export function BoardNav({ current }: { current?: Board }) {
  return (
    <nav aria-label="Leaderboards" className={styles.boardNav}>
      <ul>
        {BOARDS.map((board) => (
          <li key={board}>
            <Link href={`/leaderboards/${board}`} aria-current={board === current ? 'page' : undefined}>
              {boardText(board)}
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}

/** One ranked person: the figure the board ranks by, then the supporting numbers. A yearly rate shows only after a year of calls (R7a). */
export function BoardRow({ row }: { row: LeaderboardRow }) {
  const { person, stats, headline, rank } = row;
  const about = [groupText(person.group), person.organization].filter(Boolean).join(' · ');
  const more: string[] = [];
  let label: string;
  let value: string;
  let note: string | null = null;

  if (person.group === 'ceo') {
    label = '95% lower bound on hit rate';
    value = stats.claimWilson === null ? 'Not enough resolved claims' : formatPercent(stats.claimWilson, { signed: false });
    more.push(`Hit rate ${hitRateText(stats, 'resolved claims')}`);
    if (stats.deadlinesMoved > 0) more.push(`${stats.deadlinesMoved} deadlines moved`);
  } else if (headline.kind === 'cagr') {
    label = 'Gap';
    value = `${formatPoints(headline.gap)} a year`;
    more.push(`CAGR ${formatPercent(headline.cagr)}`, `S&P 500 ${formatPercent(headline.benchmarkCagr)}`);
    more.push(`Hit rate ${hitRateText(stats)}`, `${stats.scorableCalls} scored calls`);
  } else if (headline.kind === 'total') {
    label = 'Return so far';
    value = `${formatPercent(headline.total)} against ${formatPercent(headline.benchmarkTotal)} for the S&P 500`;
    note = 'Less than a year of calls, so no yearly rate yet.';
    more.push(`Hit rate ${hitRateText(stats)}`, `${stats.scorableCalls} scored calls`);
  } else {
    // A ranked non-CEO has a gap, which only a portfolio produces: nothing else reaches a row without one (R7d).
    return null;
  }

  return (
    <li className={styles.boardRow}>
      <span className={styles.rank} aria-label={`Rank ${rank}`}>
        {rank}
      </span>
      <span className={`${styles.avatar} ${styles.avatarSmall}`} aria-hidden="true">
        {initials(person.name)}
      </span>
      <div className={styles.boardBody}>
        <h2 className={styles.boardName}>
          <Link href={`/people/${person.slug}`}>{person.name}</Link>
        </h2>
        <p className={styles.meta}>{about}</p>
        <p className={styles.boardFigure}>
          <span className={styles.tileLabel}>{label}</span> <strong>{value}</strong>
        </p>
        {note && <p className={styles.note}>{note}</p>}
        <p className={styles.boardMore}>{more.join(' · ')}</p>
      </div>
    </li>
  );
}
