import Link from 'next/link';
import { notFound } from 'next/navigation';
import { connection } from 'next/server';
import admin from '@/admin/admin.module.css';
import { AdminHeader } from '@/admin/AdminHeader';
import { PutBackForm, TakeDownForm } from '@/admin/CallForms';
import { getAdminCall } from '@/admin/queries';
import { requireAdmin } from '@/admin/session';
import { siteDb } from '@/site/db';
import { formatMadeAt, safeHref } from '@/site/display';
import styles from '@/site/site.module.css';
import { putBackAction, takeDownAction } from '../actions';

const NIGHTLY = 'Headline numbers, leaderboards and comparisons follow at the next nightly scoring run.';

/** What the step that just ran did, from the ?result= it redirected with. */
const RESULTS: Record<string, string> = {
  down: `The call is taken down. Its page now shows only a notice with your reason, and it is gone from every list. Any open flags on it were closed as upheld. ${NIGHTLY}`,
  up: `The call is back on the site. ${NIGHTLY}`,
};

/** One call as the reviewer needs it, and the form that takes it down or puts it back. */
export default async function AdminCall({ params, searchParams }: PageProps<'/admin/calls/[id]'>) {
  await connection();
  await requireAdmin();
  const { id } = await params;
  const detail = /^[1-9]\d{0,8}$/.test(id) ? await getAdminCall(siteDb(), Number(id)) : null;
  if (!detail) notFound();
  const { call, source } = detail;
  const key = String((await searchParams).result ?? '');
  const result = Object.hasOwn(RESULTS, key) ? RESULTS[key] : undefined;
  const sourceHref = safeHref(source?.url);
  const archivedHref = safeHref(source?.archivedUrl);

  return (
    <main className={`${styles.page} ${admin.wide}`}>
      <AdminHeader title={`Call ${call.id}`} current="calls" />
      <p className={styles.back}>
        <Link href="/admin/calls">Back to the calls</Link>
      </p>
      {result && (
        <p role="status" className={styles.notice}>
          {result}
        </p>
      )}

      <div className={admin.columns}>
        <section aria-labelledby="call">
          <h2 id="call">The call</h2>
          <p>
            {detail.personName}, {call.type}
          </p>
          <p>{detail.summary}</p>
          {call.resolutionTest && (
            <p>
              <strong>Resolution test:</strong> {call.resolutionTest}
            </p>
          )}
          {source?.excerpt && <blockquote className={styles.quote}>{source.excerpt}</blockquote>}
          <ul>
            <li>
              <Link href={`/calls/${call.id}`}>Public page</Link>
            </li>
            <li>
              {sourceHref ? (
                <a href={sourceHref} rel="noopener noreferrer" target="_blank">
                  Source page
                </a>
              ) : (
                <span>Source page: {source?.url ? 'not a web link' : 'none'}</span>
              )}
            </li>
            <li>
              {archivedHref ? (
                <a href={archivedHref} rel="noopener noreferrer" target="_blank">
                  Archived copy
                </a>
              ) : (
                <span>Archived copy: {source?.archivedUrl ? 'not a web link' : 'none'}</span>
              )}
            </li>
          </ul>
          <p>
            <strong>State:</strong> {call.takenDownAt ? `taken down on ${formatMadeAt(call.takenDownAt)}` : 'published'}
          </p>
        </section>

        <section aria-labelledby="action">
          {call.takenDownAt ? (
            <>
              <h2 id="action">Taken down</h2>
              <p>
                <strong>Reason shown publicly:</strong> {call.takenDownReason}
              </p>
              <p className={styles.muted}>
                Putting it back shows the call, its quote and its source again exactly as they were. {NIGHTLY}
              </p>
              <PutBackForm action={putBackAction.bind(null, call.id)} />
            </>
          ) : (
            <>
              <h2 id="action">Take this call down</h2>
              <p className={styles.muted}>
                Its page will show only that it was taken down, and your reason. It leaves the person page, the asset
                page and the home page now, and the next nightly run leaves it out of the scores. Nothing is deleted, so
                you can put it back.
                {detail.openFlags > 0 &&
                  ` The ${detail.openFlags} open flag${detail.openFlags === 1 ? '' : 's'} on it will be closed as upheld.`}
              </p>
              <TakeDownForm action={takeDownAction.bind(null, call.id)} />
            </>
          )}
        </section>
      </div>
    </main>
  );
}
