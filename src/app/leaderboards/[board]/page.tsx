import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { connection } from 'next/server';
import { cache } from 'react';
import { BoardNav, BoardRow } from '@/site/components/Boards';
import { siteDb } from '@/site/db';
import { boardText } from '@/site/display';
import { getLeaderboard, isBoard } from '@/site/queries';
import styles from '@/site/site.module.css';

/** Reads the database on every request (connection(), ruling R10a); an unknown board is a real 404. */
const loadBoard = cache(async (board: string) => {
  await connection();
  return isBoard(board) ? { board, rows: await getLeaderboard(siteDb(), board) } : null;
});

export async function generateMetadata({ params }: PageProps<'/leaderboards/[board]'>): Promise<Metadata> {
  const page = await loadBoard((await params).board);
  return { title: page ? `${boardText(page.board)} leaderboard` : 'Board not found' };
}

export default async function Leaderboard({ params }: PageProps<'/leaderboards/[board]'>) {
  const page = await loadBoard((await params).board);
  if (!page) notFound();
  const { board, rows } = page;

  return (
    <main className={styles.page}>
      <h1 className={styles.title}>{boardText(board)}</h1>
      <BoardNav current={board} />
      <p className={`${styles.muted} ${styles.lede}`}>
        {board === 'ceo'
          ? 'CEOs are ranked by the lower bound of the 95% confidence interval on their hit rate across resolved claims, so a few lucky claims cannot top the board. A person appears after at least 20 resolved claims.'
          : 'People are ranked by how far the CAGR from following their calls beat the S&P 500’s CAGR over the same dates, in percentage points a year. A person appears after at least 20 scored calls spanning at least 2 years.'}{' '}
        <Link href="/methodology">How the scores work</Link>
      </p>

      {rows.length === 0 ? (
        <div className={styles.empty}>
          <p className={styles.emptyTitle}>No one has enough scored calls yet</p>
          <p className={styles.muted}>People show up here once they pass the minimums above.</p>
        </div>
      ) : (
        <ol className={styles.ranking} aria-label="Ranking">
          {rows.map((row) => (
            <BoardRow key={row.person.id} row={row} />
          ))}
        </ol>
      )}
    </main>
  );
}
