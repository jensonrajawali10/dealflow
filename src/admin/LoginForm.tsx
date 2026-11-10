'use client';

import { useActionState } from 'react';
import { login, type LoginState } from '@/app/admin/login/actions';
import styles from '@/site/site.module.css';

/** The password field. A wrong password shows one generic message and is never put back in the field. */
export function LoginForm() {
  const [state, formAction, pending] = useActionState<LoginState, FormData>(login, null);
  return (
    <form action={formAction} className={styles.form}>
      <div className={styles.field}>
        <label htmlFor="admin-password">Password</label>
        <input id="admin-password" name="password" type="password" required autoComplete="current-password" />
      </div>
      {state && (
        <p role="alert" className={styles.error}>
          {state.error}
        </p>
      )}
      <button type="submit" className={styles.button} disabled={pending}>
        {pending ? 'Signing in…' : 'Sign in'}
      </button>
    </form>
  );
}
