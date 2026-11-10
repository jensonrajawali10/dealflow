import Link from 'next/link';
import { connection } from 'next/server';
import { PersonCallRow } from '@/site/components/PersonCalls';
import { siteDb } from '@/site/db';
import { boardText } from '@/site/display';
import { BOARDS, getLatestCalls } from '@/site/queries';
import styles from '@/site/site.module.css';

const LATEST = 6;

export default async function Home() {
  await connection(); // reads the database on every request (ruling R10a)
  const latest = await getLatestCalls(siteDb(), LATEST);

  return (
    <main className={styles.page}>
      <h1 className={styles.title}>Receipts</h1>
      <p className={styles.lede}>
        Receipts scores the market calls of TV pundits, bank strategists, CEOs and members of Congress, back to 2012.
        Every score links to the exact quote and an archived copy of where it was said. The headline number is what you
        would have earned by following someone’s calls, compared with the S&amp;P 500.
      </p>

      <section aria-labelledby="boards">
        <h2 id="boards">Leaderboards</h2>
        <ul className={styles.linkList}>
          {BOARDS.map((board) => (
            <li key={board}>
              <Link href={`/leaderboards/${board}`}>{boardText(board)}</Link>
            </li>
          ))}
        </ul>
      </section>

      <section aria-labelledby="more">
        <h2 id="more">More</h2>
        <ul className={styles.linkList}>
          <li>
            <Link href="/compare">Compare two people</Link>
          </li>
          <li>
            <Link href="/methodology">How the scores work</Link>
          </li>
        </ul>
      </section>

      <section aria-labelledby="latest">
        <h2 id="latest">Latest calls</h2>
        {latest.length === 0 ? (
          <p className={styles.muted}>No calls have been added yet.</p>
        ) : (
          <ol className={styles.rows}>
            {latest.map((view) => (
              <PersonCallRow key={view.call.id} view={view} />
            ))}
          </ol>
        )}
      </section>
    </main>
  );
}
