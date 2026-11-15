import Link from 'next/link';
import { connection } from 'next/server';
import admin from '@/admin/admin.module.css';
import { AdminHeader } from '@/admin/AdminHeader';
import { ClaimForm } from '@/admin/ClaimForm';
import { listOpenClaims } from '@/admin/queries';
import { requireAdmin } from '@/admin/session';
import { nyDate } from '@/prices/calendar';
import { siteDb } from '@/site/db';
import { safeHref } from '@/site/display';
import styles from '@/site/site.module.css';
import { resolveClaimAction } from './actions';

/** Claims past their deadline that nobody has resolved: a reviewer decides whether each promise was kept. */
export default async function Claims() {
  await connection();
  await requireAdmin();
  const claims = await listOpenClaims(siteDb(), nyDate(new Date()));

  return (
    <main className={`${styles.page} ${admin.wide}`}>
      <AdminHeader title="Claims to resolve" current="claims" />
      <p className={styles.muted}>
        These claims are past their deadline and have no result yet. Read the resolution test and the source, then mark
        each one True (the promise was kept) or False (it was missed). Your reason is shown in the public change log.
        Scores update with the nightly run.
      </p>
      {claims.length === 0 ? (
        <p className={styles.notice}>No claim is waiting for a result.</p>
      ) : (
        <ul className={admin.list}>
          {claims.map((c) => {
            const href = safeHref(c.sourceUrl);
            return (
              <li key={c.callId}>
                <h2>
                  {c.personName}: {c.claimText ?? 'No claim text'}
                </h2>
                <p className={styles.meta}>Deadline {c.deadline ?? 'none'}</p>
                <p>
                  <strong>Resolution test:</strong> {c.resolutionTest ?? 'none'}
                </p>
                <p>
                  <Link href={`/calls/${c.callId}`}>Call page</Link>
                  {' · '}
                  {href ? (
                    <a href={href} rel="noopener noreferrer" target="_blank">
                      Source page
                    </a>
                  ) : (
                    <span className={styles.muted}>No source link</span>
                  )}
                </p>
                <ClaimForm action={resolveClaimAction.bind(null, c.callId)} />
              </li>
            );
          })}
        </ul>
      )}
    </main>
  );
}
