'use client';

import { useActionState, useId } from 'react';
import type { CallState } from '@/app/admin/calls/actions';
import styles from '@/site/site.module.css';
import admin from './admin.module.css';

type Action = (previous: CallState, form: FormData) => Promise<CallState>;

const Problem = ({ state }: { state: CallState }) =>
  state && (
    <p role="alert" className={styles.error}>
      {state.error}
    </p>
  );

/** "Find a call": a call number or a public call address. */
export function FindCallForm({ action }: { action: Action }) {
  const [state, formAction, pending] = useActionState(action, null);
  const id = useId();
  return (
    <form action={formAction} className={`${styles.form} ${admin.form}`}>
      <div className={styles.field}>
        <label htmlFor={`${id}-call`}>Call number or call address</label>
        <input id={`${id}-call`} name="call" type="text" defaultValue={state?.value ?? ''} aria-describedby={`${id}-hint`} />
        <p id={`${id}-hint`} className={styles.hint}>
          Like 123, /calls/123 or the full address of the call page.
        </p>
      </div>
      <Problem state={state} />
      <div className={admin.actions}>
        <button type="submit" className={styles.button} disabled={pending}>
          Find the call
        </button>
      </div>
    </form>
  );
}

/** The public reason, and the button that takes the call down. The page binds the call id into `action`. */
export function TakeDownForm({ action }: { action: Action }) {
  const [state, formAction, pending] = useActionState(action, null);
  const id = useId();
  return (
    <form action={formAction} className={`${styles.form} ${admin.form}`}>
      <div className={styles.field}>
        <label htmlFor={`${id}-reason`}>Reason (shown publicly on the call page)</label>
        <textarea id={`${id}-reason`} name="reason" rows={3} maxLength={2000} defaultValue={state?.value ?? ''} aria-describedby={`${id}-hint`} />
        <p id={`${id}-hint`} className={styles.hint}>
          Everyone can read this reason. Say what was wrong, and do not repeat the quote.
        </p>
      </div>
      <Problem state={state} />
      <div className={admin.actions}>
        <button type="submit" className={`${styles.button} ${admin.danger}`} disabled={pending}>
          Take this call down
        </button>
      </div>
    </form>
  );
}

/** The reason, and the button that puts a taken-down call back. The page binds the call id into `action`. */
export function PutBackForm({ action }: { action: Action }) {
  const [state, formAction, pending] = useActionState(action, null);
  const id = useId();
  return (
    <form action={formAction} className={`${styles.form} ${admin.form}`}>
      <div className={styles.field}>
        <label htmlFor={`${id}-reason`}>Why it is going back (kept in the call&apos;s change log)</label>
        <textarea id={`${id}-reason`} name="reason" rows={3} maxLength={2000} defaultValue={state?.value ?? ''} />
      </div>
      <Problem state={state} />
      <div className={admin.actions}>
        <button type="submit" className={styles.button} disabled={pending}>
          Put this call back
        </button>
      </div>
    </form>
  );
}
