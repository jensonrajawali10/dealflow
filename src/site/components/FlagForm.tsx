'use client';

import { useActionState } from 'react';
import type { FlagResult } from '../queries';
import styles from '../site.module.css';

type FlagAction = (previous: FlagResult | null, form: FormData) => Promise<FlagResult>;

/** The flag form on a call page. The page binds the call id into `action`. */
export function FlagForm({ action }: { action: FlagAction }) {
  const [state, formAction, pending] = useActionState(action, null);
  if (state?.ok) {
    return (
      <p role="status" className={styles.notice}>
        {state.message ?? 'Thanks. A reviewer will check this call.'}
      </p>
    );
  }
  const problem = state && !state.ok ? state : null;
  return (
    <form action={formAction} className={styles.form}>
      <div className={styles.field}>
        <label htmlFor="flag-email">Your email</label>
        <input
          id="flag-email"
          name="email"
          type="email"
          required
          maxLength={254}
          autoComplete="email"
          defaultValue={problem?.values?.email}
          aria-describedby="flag-email-hint"
          aria-invalid={problem?.field === 'email' || undefined}
        />
        <p id="flag-email-hint" className={styles.hint}>
          Only for the reviewer, in case they need to ask you something. It is never shown on the site.
        </p>
      </div>
      <div className={styles.field}>
        <label htmlFor="flag-reason">What is wrong with this call?</label>
        <textarea
          id="flag-reason"
          name="reason"
          required
          minLength={10}
          maxLength={2000}
          rows={4}
          defaultValue={problem?.values?.reason}
          aria-describedby="flag-reason-hint"
          aria-invalid={problem?.field === 'reason' || undefined}
        />
        <p id="flag-reason-hint" className={styles.hint}>
          At least 10 characters. Say what you think the quote, date or score should be.
        </p>
      </div>
      {problem && (
        <p role="alert" className={styles.error}>
          {problem.error}
        </p>
      )}
      <button type="submit" className={styles.button} disabled={pending}>
        {pending ? 'Sending…' : 'Send flag'}
      </button>
    </form>
  );
}
