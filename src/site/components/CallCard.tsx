import Link from 'next/link';
import type { Verdict } from '../../core/types';
import {
  callHeadline,
  entryPending,
  formatDay,
  formatLevel,
  formatMadeAt,
  formatPercent,
  formatPoints,
  safeHref,
  tradeAccountText,
  verdictText,
} from '../display';
import type { CallLink, CallView, SourceView, VerdictView } from '../queries';
import styles from '../site.module.css';

// One call in a person's thread, and the pieces the call page reuses for its receipt.

const VERDICT_CLASS: Record<Verdict, string> = {
  right: styles.right,
  wrong: styles.wrong,
  open: styles.open,
  not_scorable: styles.neutral,
};

export function CallCard({ view }: { view: CallView }) {
  const { call: c, asset } = view;
  const titleId = `call-${c.id}`;
  return (
    <article className={styles.card} aria-labelledby={titleId}>
      <div className={styles.cardHead}>
        <h4 id={titleId} className={styles.cardTitle}>
          <Link href={`/calls/${c.id}`}>{callHeadline(c, asset)}</Link>
        </h4>
        <VerdictBadges view={view} />
      </div>
      <p className={styles.meta}>Made {formatMadeAt(c.madeAt)}</p>
      <TradeAccount call={c} />
      <ReaffirmNote view={view} />
      <Quote source={view.source} />
      <SourceLinks source={view.source} label={callHeadline(c, asset)} />
      <WhatHappened view={view} />
      <ThreadLinks before={view.before} after={view.after} />
    </article>
  );
}

/** For a filed trade: whose account it was in and the disclosed value range. Nothing for any other call. */
export function TradeAccount({ call }: { call: Pick<CallView['call'], 'owner' | 'amountRange'> }) {
  const text = tradeAccountText(call.owner, call.amountRange);
  return text ? <p className={styles.meta}>{text}</p> : null;
}

export function VerdictBadge({ verdict }: { verdict: VerdictView }) {
  return <span className={`${styles.badge} ${VERDICT_CLASS[verdict.verdict]}`}>{verdictText(verdict)}</span>;
}

/** The verdict, and "Under review" while a flag is open. A reaffirm shows the verdict of the call it reaffirms. */
export function VerdictBadges({ view }: { view: Pick<CallView, 'verdict' | 'reaffirms' | 'openFlag'> }) {
  return (
    <p className={styles.badges}>
      <VerdictBadge verdict={view.reaffirms?.verdict ?? view.verdict} />
      {view.openFlag && <span className={`${styles.badge} ${styles.review}`}>Under review</span>}
    </p>
  );
}

/** For a reaffirm ("still a buy"), a link to the call it reaffirms (ruling R5d). */
export function ReaffirmNote({ view }: { view: Pick<CallView, 'reaffirms'> }) {
  if (!view.reaffirms) return null;
  return (
    <p className={styles.note}>
      Reaffirms the <Link href={`/calls/${view.reaffirms.id}`}>{formatMadeAt(view.reaffirms.madeAt)} call</Link>, so
      it shares that call’s verdict and window.
    </p>
  );
}

export function Quote({ source }: { source: SourceView | null }) {
  if (!source?.excerpt) return null;
  return <blockquote className={styles.quote}>“{source.excerpt}”</blockquote>;
}

/**
 * The outlet, the source link and the archived copy; once the source link is broken, only the archived copy. `label`
 * (the call's headline) names each link for screen readers, since every card has the same two. A link that isn't
 * http(s) shows as plain text.
 */
export function SourceLinks({ source, label }: { source: SourceView | null; label: string }) {
  if (!source) return null;
  const from = [source.outlet, source.publishedAt && formatMadeAt(source.publishedAt)].filter(Boolean).join(', ');
  const sourceHref = safeHref(source.url);
  const archivedHref = safeHref(source.archivedUrl);
  const archived = archivedHref ? (
    <a href={archivedHref} rel="noreferrer" aria-label={`Archived copy of ${label}`}>
      Archived copy
    </a>
  ) : null;
  return (
    <p className={styles.sourceLine}>
      {from && <span>{from}</span>}
      {source.linkOk ? (
        sourceHref ? (
          <a href={sourceHref} rel="noreferrer" aria-label={`Source for ${label}`}>
            Source
          </a>
        ) : (
          <span>Source: {source.url}</span>
        )
      ) : (
        <span>The original link no longer works.</span>
      )}
      {archived ?? (source.archivedUrl ? <span>Archived copy: {source.archivedUrl}</span> : !source.linkOk && <span>No archived copy was saved.</span>)}
    </p>
  );
}

/** What the call's window measured, from its stored outcome; `empty` is shown when there is nothing to show. */
export function WhatHappened({
  view,
  empty,
}: {
  view: Pick<CallView, 'call' | 'outcome' | 'asset' | 'verdict'>;
  empty?: string;
}) {
  if (entryPending({ type: view.call.type, verdict: view.verdict, outcome: view.outcome })) {
    return (
      <div className={styles.pending}>
        <p>
          <strong>Open · entry pending</strong>
        </p>
        <p className={styles.muted}>Entry is the close of the next trading day.</p>
      </div>
    );
  }
  const rows = facts(view);
  if (rows.length === 0) return empty ? <p className={styles.muted}>{empty}</p> : null;
  return (
    <dl className={styles.facts}>
      {rows.map(([term, value]) => (
        <div key={term}>
          <dt>{term}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Links to the calls just before and after it in its thread. */
export function ThreadLinks({ before, after }: { before: CallLink | null; after: CallLink | null }) {
  if (!before && !after) return null;
  return (
    <p className={styles.threadLinks}>
      {before && <Link href={`/calls/${before.id}`}>Earlier call: {formatMadeAt(before.madeAt)}</Link>}
      {after && <Link href={`/calls/${after.id}`}>Later call: {formatMadeAt(after.madeAt)}</Link>}
    </p>
  );
}

/** Term and value pairs for WhatHappened: rule 1 returns, rule 2 levels, or a claim's test. */
function facts({ call: c, outcome: o, asset }: Pick<CallView, 'call' | 'outcome' | 'asset'>): [string, string][] {
  const rows: [string, string][] = [];
  if (c.type === 'claim') {
    if (c.resolutionTest) rows.push(['Resolution test', c.resolutionTest]);
    if (c.deadline) rows.push(['Deadline', formatDay(c.deadline)]);
    return rows;
  }
  if (!o || o.entryDate === null || o.entryPrice === null) return rows;
  if (o.rule === 2) {
    rows.push(['Level when made', `${formatLevel(o.entryPrice)} on ${formatDay(o.entryDate)}`]);
    if (o.exitDate !== null && o.exitPrice !== null) {
      rows.push(['Level at the deadline', `${formatLevel(o.exitPrice)} on ${formatDay(o.exitDate)}`]);
      if (o.missPct !== null) rows.push(['Missed the target by', formatPercent(o.missPct, { signed: false })]);
    } else if (o.assetReturn !== null) {
      rows.push(['Change so far', formatPercent(o.assetReturn)]);
    }
    return rows;
  }
  const soFar = o.exitDate === null ? ' so far' : '';
  const held = o.exitDate === null ? `Since ${formatDay(o.entryDate)}, still open` : `${formatDay(o.entryDate)} to ${formatDay(o.exitDate)}`;
  rows.push(['Held', held]);
  if (o.assetReturn !== null) rows.push([asset?.name ?? 'Asset', `${formatPercent(o.assetReturn)}${soFar}`]);
  if (o.benchmarkReturn !== null) rows.push(['S&P 500', `${formatPercent(o.benchmarkReturn)}${soFar}`]);
  if (o.excessReturn !== null) rows.push(['Difference', formatPoints(o.excessReturn)]);
  return rows;
}
