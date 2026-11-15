import Link from 'next/link';
import { connection } from 'next/server';
import admin from '@/admin/admin.module.css';
import { AdminHeader } from '@/admin/AdminHeader';
import { listOpenFlags } from '@/admin/queries';
import { requireAdmin } from '@/admin/session';
import { siteDb } from '@/site/db';
import styles from '@/site/site.module.css';

/** Open flags: readers who say a call is wrong. A flagged call shows "Under review" until a reviewer decides. */
export default async function Flags() {
  await connection();
  await requireAdmin();
  const flags = await listOpenFlags(siteDb());

  return (
    <main className={`${styles.page} ${admin.wide}`}>
      <AdminHeader title="Flags" current="flags" />
      <p className={styles.muted}>Open the flag to see the call, the reader&apos;s reason and what you can do about it.</p>
      {flags.length === 0 ? (
        <p className={styles.notice}>No flag is open.</p>
      ) : (
        <ul className={admin.list}>
          {flags.map((f) => (
            <li key={f.flagId}>
              <h2>
                <Link href={`/admin/flags/${f.flagId}`}>
                  Flag {f.flagId}: {f.personName}, {f.type}
                </Link>
              </h2>
              <p>{f.summary}</p>
              <p>
                <strong>Reader&apos;s reason:</strong> {f.reason}
              </p>
              <p className={styles.meta}>From {f.email ?? 'no email given'}</p>
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}
