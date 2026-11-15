'use client';

import { useActionState, useId } from 'react';
import type { ClaimState } from '@/app/admin/claims/actions';
import styles from '@/site/site.module.css';
import admin from './admin.module.css';

type Action = (previous: ClaimState, form: FormData) => Promise<ClaimState>;

/** The note and the True and False buttons for one claim. The page binds the call id into `action`. */
export function ClaimForm({ action }: { action: Action }) {
  const [state, formAction, pending] = useActionState(action, null);
  const id = useId();
  return (
    <form action={formAction} className={`${styles.form} ${admin.form}`}>
      <div className={styles.field}>
        <label htmlFor={`${id}-note`}>Reason (shown in the public change log)</label>
        <textarea id={`${id}-note`} name="note" rows={2} maxLength={2000} defaultValue={state?.note ?? ''} />
      </div>
      {state && (
        <p role="alert" className={styles.error}>
          {state.error}
        </p>
      )}
      <div className={admin.actions}>
        <button type="submit" name="resolution" value="true" className={styles.button} disabled={pending}>
          True: it was kept
        </button>
        <button type="submit" name="resolution" value="false" className={`${styles.button} ${admin.danger}`} disabled={pending}>
          False: it was missed
        </button>
      </div>
    </form>
  );
}
