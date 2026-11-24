import Link from 'next/link';
import { connection } from 'next/server';
import admin from '@/admin/admin.module.css';
import { AdminHeader } from '@/admin/AdminHeader';
import { FindCallForm } from '@/admin/CallForms';
import { listTakenDown } from '@/admin/queries';
import { requireAdmin } from '@/admin/session';
import { siteDb } from '@/site/db';
import { formatMadeAt } from '@/site/display';
import styles from '@/site/site.module.css';
import { findCallAction } from './actions';

/** Find a published call to take down, and the calls that are down now. */
export default async function Calls() {
  await connection();
  await requireAdmin();
  const down = await listTakenDown(siteDb());

  return (
    <main className={`${styles.page} ${admin.wide}`}>
      <AdminHeader title="Calls" current="calls" />
      <section aria-labelledby="find">
        <h2 id="find">Find a call</h2>
        <p className={styles.muted}>
          To take a published call off the site, open it here. The call number is the last part of its public address.
        </p>
        <FindCallForm action={findCallAction} />
      </section>

      <section aria-labelledby="down">
        <h2 id="down">Taken down</h2>
        {down.length === 0 ? (
          <p className={styles.notice}>No call is taken down.</p>
        ) : (
          <ul className={admin.list}>
            {down.map((c) => (
              <li key={c.callId}>
                <h3>
                  <Link href={`/admin/calls/${c.callId}`}>
                    Call {c.callId}: {c.personName}
                  </Link>
                </h3>
                <p className={styles.meta}>Taken down on {formatMadeAt(c.at)}</p>
                <p>{c.reason}</p>
              </li>
            ))}
          </ul>
        )}
      </section>
    </main>
  );
}
