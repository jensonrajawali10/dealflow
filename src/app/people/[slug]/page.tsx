import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { connection } from 'next/server';
import { cache, Fragment } from 'react';
import { CallCard } from '@/site/components/CallCard';
import { CallRow } from '@/site/components/CallRow';
import { GrowthChart } from '@/site/components/GrowthChart';
import { StatTiles } from '@/site/components/StatTiles';
import { ThreadChart } from '@/site/components/ThreadChart';
import { siteDb } from '@/site/db';
import { assetTitle, groupText, initials } from '@/site/display';
import { CHART_LIMIT, getPersonPage, type ThreadView } from '@/site/queries';
import styles from '@/site/site.module.css';

/** Reads the database on every request (connection(), ruling R10a); once per request for the page and its title. */
const loadPerson = cache(async (slug: string) => {
  await connection();
  return getPersonPage(siteDb(), slug);
});

export async function generateMetadata({ params }: PageProps<'/people/[slug]'>): Promise<Metadata> {
  const page = await loadPerson((await params).slug);
  return { title: page ? `${page.person.name}: calls and results` : 'Person not found' };
}

export default async function PersonPage({ params }: PageProps<'/people/[slug]'>) {
  const page = await loadPerson((await params).slug);
  if (!page) notFound();
  const { person, stats, portfolio, latestCalls, threads } = page;
  const about = [person.role, person.organization].filter(Boolean).join(', ');

  return (
    <main className={styles.page}>
      <header className={styles.person}>
        <span className={styles.avatar} aria-hidden="true">
          {initials(person.name)}
        </span>
        <div>
          <h1 className={styles.title}>{person.name}</h1>
          <p className={styles.meta}>{[groupText(person.group), about].filter(Boolean).join(' · ')}</p>
        </div>
      </header>

      <section aria-labelledby="results">
        <h2 id="results" className={styles.srOnly}>
          Results
        </h2>
        <StatTiles stats={stats} portfolio={portfolio} group={person.group} />
      </section>

      {portfolio.length > 1 && (
        <section aria-labelledby="growth">
          <h2 id="growth">Growth of $10,000</h2>
          <GrowthChart days={portfolio} />
        </section>
      )}

      {latestCalls.length > 0 && (
        <section aria-labelledby="latest">
          <h2 id="latest">Latest calls</h2>
          <ol className={styles.rows}>
            {latestCalls.map((view) => (
              <CallRow key={view.call.id} view={view} />
            ))}
          </ol>
        </section>
      )}

      {threads.length > 0 && (
        <section aria-labelledby="threads">
          <h2 id="threads">Calls by asset</h2>
          {threads.map((thread, i) => (
            <Fragment key={thread.asset?.id ?? 'claims'}>
              {thread.asset && !thread.charted && threads.slice(0, i).every((t) => !t.asset || t.charted) && (
                <p className={styles.muted}>Price charts are shown for the {CHART_LIMIT} holdings with the most recent calls.</p>
              )}
              <Thread thread={thread} />
            </Fragment>
          ))}
        </section>
      )}
    </main>
  );
}

/** One asset's price chart and its calls, newest first. Claims have no asset, so no chart. */
function Thread({ thread }: { thread: ThreadView }) {
  const id = `thread-${thread.asset?.id ?? 'claims'}`;
  return (
    <section aria-labelledby={id} className={styles.thread}>
      <h3 id={id}>
        {thread.asset ? <Link href={`/assets/${thread.asset.id}`}>{assetTitle(thread.asset)}</Link> : 'Claims'}
      </h3>
      {thread.asset && thread.charted && <ThreadChart asset={thread.asset} prices={thread.prices} calls={thread.calls} />}
      <ol className={styles.cards}>
        {thread.calls.map((view) => (
          <li key={view.call.id}>
            <CallCard view={view} />
          </li>
        ))}
      </ol>
    </section>
  );
}
