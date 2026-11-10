import { notFound } from 'next/navigation';
import { connection } from 'next/server';
import { LoginForm } from '@/admin/LoginForm';
import { adminConfig } from '@/admin/session';
import styles from '@/site/site.module.css';

/** The admin password form. Not found at all while the admin area is closed (no password or session secret set). */
export default async function AdminLogin() {
  await connection();
  if (!adminConfig()) notFound();
  return (
    <main className={styles.page}>
      <h1 className={styles.title}>Admin sign in</h1>
      <LoginForm />
    </main>
  );
}
