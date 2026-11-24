import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { connection } from 'next/server';
import { cache } from 'react';
import {
  Quote,
  ReaffirmNote,
  SourceLinks,
  ThreadLinks,
  TradeAccount,
  VerdictBadge,
  VerdictBadges,
  WhatHappened,
} from '@/site/components/CallCard';
import { FlagForm } from '@/site/components/FlagForm';
import { siteDb } from '@/site/db';
import {
  assetTitle,
  callHeadline,
  changeFieldText,
  changeValueText,
  formatDay,
  formatMadeAt,
  formatPercent,
  groupText,
  initials,
} from '@/site/display';
import { getPublicCall, type CallPage, type TakenDownPage } from '@/site/queries';
import styles from '@/site/site.module.css';
import { flagCall } from './actions';

/** Reads the database on every request (connection(), ruling R10a); once per request for the page and its title. */
const loadCall = cache(async (rawId: string) => {
  await connection();
  return /^[1-9]\d{0,8}$/.test(rawId) ? getPublicCall(siteDb(), Number(rawId)) : null;
});

export async function generateMetadata({ params }: PageProps<'/calls/[id]'>): Promise<Metadata> {
  const page = await loadCall((await params).id);
  if (!page) return { title: 'Call not found' };
  // Nothing of a taken-down call goes in its title or description, and search engines are asked to drop the page.
  if ('takenDown' in page) return { title: 'This call was taken down', robots: { index: false, follow: false } };
  return { title: `${callHeadline(page.call, page.asset)}, ${formatMadeAt(page.call.madeAt)}: ${page.person.name}` };
}

/** A shareable receipt for one call. */
export default async function CallReceipt({ params }: PageProps<'/calls/[id]'>) {
  const page = await loadCall((await params).id);
  if (!page) notFound();
  if ('takenDown' in page) return <TakenDown page={page} />;
  const { call, person, asset } = page;
  const notMeasured = page.verdict.verdict === 'not_scorable' ? 'Not scorable, so nothing is measured.' : 'Nothing measured yet.';

  return (
    <main className={styles.page}>
      <p className={styles.back}>
        <span className={`${styles.avatar} ${styles.avatarSmall}`} aria-hidden="true">
          {initials(person.name)}
        </span>
        <span>
          <Link href={`/people/${person.slug}`}>{person.name}</Link> · {groupText(person.group)}
        </span>
      </p>

      <header className={styles.receiptHead}>
        <h1 className={styles.title}>{callHeadline(call, asset)}</h1>
        <p className={styles.meta}>
          Made {formatMadeAt(call.madeAt)}
          {asset && (
            <>
              {' · '}
              <Link href={`/assets/${asset.id}`}>{assetTitle(asset)}</Link>
            </>
          )}
        </p>
        <TradeAccount call={call} />
        <VerdictBadges view={page} />
      </header>

      <div className={styles.receipt}>
        <ReaffirmNote view={page} />
        <Quote source={page.source} />
        <SourceLinks source={page.source} label={callHeadline(call, asset)} />
      </div>

      <section aria-labelledby="happened">
        <h2 id="happened">What happened</h2>
        <WhatHappened view={page} empty={notMeasured} />
      </section>

      <ContextReturns page={page} />

      <section aria-labelledby="thread">
        <h2 id="thread">In this thread</h2>
        <ThreadLinks before={page.before} after={page.after} />
        {page.thread.length > 1 ? (
          <ol className={styles.threadList}>
            {page.thread.map((link) => (
              <li key={link.id} aria-current={link.id === call.id ? 'true' : undefined}>
                <span className={styles.rowDate}>{formatMadeAt(link.madeAt)}</span>
                {link.id === call.id ? (
                  <span className={`${styles.rowTitle} ${styles.current}`}>{callHeadline(link, asset)} (this call)</span>
                ) : (
                  <Link href={`/calls/${link.id}`} className={styles.rowTitle}>
                    {callHeadline(link, asset)}
                  </Link>
                )}
                <VerdictBadge verdict={link.verdict} />
              </li>
            ))}
          </ol>
        ) : (
          <p className={styles.muted}>This is the only call in its thread so far.</p>
        )}
      </section>

      <section aria-labelledby="changes">
        <h2 id="changes">Change log</h2>
        {page.changeLog.length === 0 ? (
          <p className={styles.muted}>No changes since this call was published.</p>
        ) : (
          <ol className={styles.log}>
            {page.changeLog.map((change, i) => (
              <li key={i}>
                <p>
                  <strong>{changeFieldText(change.field)}</strong> changed on {formatMadeAt(change.changedAt)}
                </p>
                <p className={styles.muted}>
                  From {changeValueText(change.oldValue)} to {changeValueText(change.newValue)}
                </p>
                <p>Reason: {change.reason}</p>
              </li>
            ))}
          </ol>
        )}
      </section>

      <section aria-labelledby="flag">
        <h2 id="flag">Flag this call</h2>
        <p className={styles.muted}>
          If the quote, the date or the score looks wrong, say so here. A reviewer checks every flag, and any correction
          shows in the change log above.
        </p>
        <FlagForm action={flagCall.bind(null, call.id)} />
      </section>
    </main>
  );
}

/** What a call that was taken down shows: the notice and the reviewer's reason, and nothing of the call. */
function TakenDown({ page }: { page: TakenDownPage }) {
  const { at, reason } = page.takenDown;
  return (
    <main className={styles.page}>
      <h1 className={styles.title}>This call was taken down</h1>
      <p>Taken down by the reviewer on {formatMadeAt(at)}.</p>
      <p>{reason}</p>
    </main>
  );
}

/** The 1- and 3-month returns after entry (rule 1 calls), shown for context only. */
function ContextReturns({ page }: { page: CallPage }) {
  const o = page.outcome;
  if (!o || o.rule !== 1 || o.entryDate === null) return null;
  const name = page.asset?.name ?? 'Asset';
  const line = (ret: number | null, benchmark: number | null) =>
    ret === null
      ? 'Not available yet'
      : [`${name} ${formatPercent(ret)}`, benchmark !== null && `S&P 500 ${formatPercent(benchmark)}`]
          .filter(Boolean)
          .join(' · ');
  return (
    <section aria-labelledby="context">
      <h2 id="context">For context</h2>
      <p className={styles.muted}>
        Returns from the entry close on {formatDay(o.entryDate)}. Only the window above counts toward the score.
      </p>
      <dl className={styles.facts}>
        <div>
          <dt>1 month after entry</dt>
          <dd>{line(o.ret1m, o.benchmark1m)}</dd>
        </div>
        <div>
          <dt>3 months after entry</dt>
          <dd>{line(o.ret3m, o.benchmark3m)}</dd>
        </div>
      </dl>
    </section>
  );
}
