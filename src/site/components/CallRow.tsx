import Link from 'next/link';
import { callHeadline, formatMadeAt } from '../display';
import type { CallView } from '../queries';
import styles from '../site.module.css';
import { VerdictBadges } from './CallCard';

/** One line in a list of calls: date made, what was called (linking to its receipt) and the verdict. */
export function CallRow({ view }: { view: CallView }) {
  const { call: c, asset } = view;
  return (
    <li className={styles.row}>
      <span className={styles.rowDate}>{formatMadeAt(c.madeAt)}</span>
      <Link href={`/calls/${c.id}`} className={styles.rowTitle}>
        {callHeadline(c, asset)}
      </Link>
      <VerdictBadges view={view} />
    </li>
  );
}
