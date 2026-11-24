import Link from 'next/link';
import { logout } from '@/app/admin/review/actions';
import styles from '@/site/site.module.css';
import admin from './admin.module.css';

const PAGES = [
  { key: 'review', href: '/admin/review', label: 'Review queue' },
  { key: 'claims', href: '/admin/claims', label: 'Claims to resolve' },
  { key: 'flags', href: '/admin/flags', label: 'Flags' },
  { key: 'calls', href: '/admin/calls', label: 'Calls' },
] as const;

/** The title of an admin page, the log-out button and the links between the admin pages. */
export function AdminHeader({ title, current }: { title: string; current: (typeof PAGES)[number]['key'] }) {
  return (
    <>
      <div className={admin.topbar}>
        <h1 className={styles.title}>{title}</h1>
        <form action={logout}>
          <button type="submit" className={`${styles.button} ${admin.secondary}`}>
            Log out
          </button>
        </form>
      </div>
      <nav aria-label="Admin pages" className={admin.nav}>
        {PAGES.map((p) => (
          <Link key={p.key} href={p.href} aria-current={p.key === current ? 'page' : undefined}>
            {p.label}
          </Link>
        ))}
      </nav>
    </>
  );
}
