import Link from 'next/link';
import { connection } from 'next/server';
import admin from '@/admin/admin.module.css';
import { AdminHeader } from '@/admin/AdminHeader';
import { getOverview, listWaiting, skippedLine, type QueueRow } from '@/admin/queries';
import { reasonLabel } from '@/admin/reasons';
import { requireAdmin } from '@/admin/session';
import { siteDb } from '@/site/db';
import styles from '@/site/site.module.css';

/** `?job=12` for a job, `?job=none` for the importer drafts; anything else shows no list. */
function jobParam(raw: string | string[] | undefined): number | null | undefined {
  if (raw === 'none') return null;
  return typeof raw === 'string' && /^[1-9]\d{0,8}$/.test(raw) ? Number(raw) : undefined;
}

/** The review queue: every job's spot-check progress and error rate, and the drafts of the job picked. */
export default async function ReviewQueue({ searchParams }: PageProps<'/admin/review'>) {
  await connection();
  await requireAdmin();
  const db = siteDb();
  const picked = jobParam((await searchParams).job);
  const overview = await getOverview(db);
  const rows = [...overview.jobs, ...(overview.importer ? [overview.importer] : [])];
  const drafts = picked === undefined ? [] : await listWaiting(db, picked);

  return (
    <main className={`${styles.page} ${admin.wide}`}>
      <AdminHeader title="Review queue" current="review" />

      <div className={admin.tableWrap}>
        <table className={admin.table}>
          <caption className={styles.srOnly}>Jobs and importer drafts waiting for review</caption>
          <thead>
            <tr>
              <th scope="col">Job</th>
              <th scope="col">Status</th>
              <th scope="col">Drafts</th>
              <th scope="col">Waiting</th>
              <th scope="col">Sampled reviewed</th>
              <th scope="col">Error rate</th>
              <th scope="col">Review</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.jobId ?? 'importer'}>
                <th scope="row">{rowName(row)}</th>
                <td>{statusWords(row)}</td>
                <td>{row.total}</td>
                <td>{row.waiting}</td>
                <td>{row.jobId === null ? 'n/a' : `${row.sampledReviewed} of ${row.sampledTotal}`}</td>
                <td>{row.jobId === null ? 'n/a' : errorRate(row)}</td>
                <td>
                  {row.waiting > 0 ? (
                    <Link href={`/admin/review?job=${row.jobId ?? 'none'}`} aria-label={`Review drafts of ${rowName(row)}`}>
                      Review {row.waiting}
                    </Link>
                  ) : (
                    <span className={styles.muted}>Nothing waiting</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {rows.map((row) => {
        const line = skippedLine(row);
        return line && <p key={`skipped-${row.jobId}`}>{line}</p>;
      })}
      {rows.length === 0 && <p className={styles.muted}>No jobs or drafts yet.</p>}
      {overview.unparsedFilings > 0 && (
        <p className={styles.muted}>
          {overview.unparsedFilings} unparsed {overview.unparsedFilings === 1 ? 'filing is' : 'filings are'} waiting for the scan
          reader. They can&apos;t be reviewed here.
        </p>
      )}

      {picked !== undefined && (
        <section aria-labelledby="drafts">
          <h2 id="drafts">Drafts to review</h2>
          {drafts.length === 0 ? (
            <p className={styles.muted}>Nothing is waiting here.</p>
          ) : (
            <ul>
              {drafts.map((d) => (
                <li key={d.id}>
                  <Link href={`/admin/review/${d.id}`}>
                    Draft {d.id}: {d.personName ?? 'no person'}, {d.assetName ?? 'no asset'}, {d.type ?? 'no type'}
                    {d.direction ? ` ${d.direction}` : ''}
                  </Link>
                  <span className={styles.muted}>
                    {' '}
                    · {d.sampled ? 'sampled' : 'not sampled'}
                    {d.confidence ? ` · ${d.confidence} confidence` : ''}
                    {d.reason ? ` · ${reasonLabel(d.reason)}` : ''}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </main>
  );
}

function rowName(row: QueueRow): string {
  return row.jobId === null ? row.feed : `${row.feed}${row.year ?? row.day ? ` ${row.year ?? row.day}` : ''} (job ${row.jobId})`;
}

/** Wrong sampled drafts out of reviewed sampled drafts; "n/a" before the first review. */
function errorRate(row: QueueRow): string {
  if (row.sampledReviewed === 0) return 'n/a';
  return `${((row.sampledWrong / row.sampledReviewed) * 100).toFixed(1)}%`;
}

/** A job's status in plain words; a sent-back job also says how many mistakes it was sent back with. */
function statusWords(row: QueueRow): string {
  switch (row.status) {
    case null:
      return '';
    case 'awaiting_review':
      return 'Waiting for review';
    case 'published':
      return 'Published';
    case 'returned':
      return `Sent back (${row.mistakes} ${row.mistakes === 1 ? 'mistake' : 'mistakes'})`;
    case 'blocked_total_cap':
      return 'Blocked by the total cost cap';
    case 'capped':
      return row.note ? `Paused: ${row.note}` : 'Paused until the next run';
    default:
      return row.status.charAt(0).toUpperCase() + row.status.slice(1);
  }
}
