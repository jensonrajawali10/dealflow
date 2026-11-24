import Link from 'next/link';
import { notFound } from 'next/navigation';
import { connection } from 'next/server';
import admin from '@/admin/admin.module.css';
import { AdminHeader } from '@/admin/AdminHeader';
import { DismissForm, UpholdForm } from '@/admin/FlagForms';
import { getFlagDetail } from '@/admin/queries';
import { valuesOf } from '@/admin/review-form';
import { requireAdmin } from '@/admin/session';
import { siteDb } from '@/site/db';
import { safeHref } from '@/site/display';
import styles from '@/site/site.module.css';
import { dismissFlagAction, upholdFlagAction } from '../actions';

/** One flag: the call as it stands, the reader's reason, and the two ways to decide it. */
export default async function FlagPage({ params }: PageProps<'/admin/flags/[flagId]'>) {
  await connection();
  await requireAdmin();
  const { flagId } = await params;
  const detail = /^[1-9]\d{0,8}$/.test(flagId) ? await getFlagDetail(siteDb(), Number(flagId)) : null;
  if (!detail) notFound();
  const { flag, call, source } = detail;
  const sourceHref = safeHref(source?.url);
  const archivedHref = safeHref(source?.archivedUrl);

  return (
    <main className={`${styles.page} ${admin.wide}`}>
      <AdminHeader title={`Flag ${flag.id}`} current="flags" />
      <p className={styles.back}>
        <Link href="/admin/flags">Back to the flags</Link>
      </p>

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
              <Link href={`/calls/${call.id}`}>Call page</Link>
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

          <h2>The flag</h2>
          <p>{flag.reason}</p>
          <p className={styles.meta}>From {flag.email ?? 'no email given'}</p>
        </section>

        <section aria-labelledby="decide">
          <h2 id="decide">Decide</h2>
          {flag.status === 'open' ? (
            <>
              <h3>Dismiss</h3>
              <p className={styles.muted}>The call is right. It stays as it is and no longer shows &quot;Under review&quot; (unless another flag is open).</p>
              <DismissForm action={dismissFlagAction.bind(null, flag.id)} />
              <h3>Uphold</h3>
              <p className={styles.muted}>
                The flag is right. Correct the call here; the reason goes in the public change log.
              </p>
              <p>
                <Link href={`/admin/calls/${call.id}`}>Take this call down instead</Link>
              </p>
              <UpholdForm
                action={upholdFlagAction.bind(null, flag.id)}
                initial={valuesOf(call, null)}
                personName={detail.personName}
                assetName={detail.assetName}
              />
            </>
          ) : (
            <p className={styles.notice}>
              This flag was {flag.status}
              {flag.decidedAt ? ` on ${flag.decidedAt.toISOString().slice(0, 10)}` : ''}
              {flag.decisionNote ? `: ${flag.decisionNote}` : '.'}
            </p>
          )}
        </section>
      </div>
    </main>
  );
}
