import Link from 'next/link';
import { callHeadline, formatMadeAt, groupText } from '../display';
import { nyDate } from '../../prices/calendar';
import type { PersonCall } from '../queries';
import styles from '../site.module.css';
import { ReaffirmNote, VerdictBadges, WhatHappened } from './CallCard';

/** Who made a call, linking to their page: "Dana Demo · TV pundit". */
function Maker({ view }: { view: PersonCall }) {
  return (
    <>
      <Link href={`/people/${view.person.slug}`}>{view.person.name}</Link> · {groupText(view.person.group)}
    </>
  );
}

/** A call with who made it, its verdict and what happened since: the asset page's entries. */
export function PersonCallCard({ view }: { view: PersonCall }) {
  const { call: c, asset } = view;
  const titleId = `asset-call-${c.id}`;
  return (
    <article className={styles.card} aria-labelledby={titleId}>
      <div className={styles.cardHead}>
        <h2 id={titleId} className={styles.cardTitle}>
          <Link href={`/calls/${c.id}`}>{callHeadline(c, asset)}</Link>
        </h2>
        <VerdictBadges view={view} />
      </div>
      <p className={styles.meta}>
        <Maker view={view} /> · Made <time dateTime={nyDate(c.madeAt)}>{formatMadeAt(c.madeAt)}</time>
      </p>
      <ReaffirmNote view={view} />
      <WhatHappened view={view} />
    </article>
  );
}

/** One line for the home page's latest calls: date, who made it, what was called, the verdict. */
export function PersonCallRow({ view }: { view: PersonCall }) {
  const { call: c, asset } = view;
  return (
    <li className={styles.row}>
      <span className={styles.rowDate}>{formatMadeAt(c.madeAt)}</span>
      <span className={styles.rowTitle}>
        <Link href={`/calls/${c.id}`}>{callHeadline(c, asset)}</Link>
        <span className={styles.muted}>
          {' '}
          by <Link href={`/people/${view.person.slug}`}>{view.person.name}</Link>
        </span>
      </span>
      <VerdictBadges view={view} />
    </li>
  );
}
