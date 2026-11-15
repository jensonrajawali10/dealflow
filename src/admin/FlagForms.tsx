'use client';

import { useActionState, useId } from 'react';
import type { FlagState } from '@/app/admin/flags/actions';
import { CALL_TYPES, DIRECTIONS, NOT_SCORABLE_REASONS } from '@/core/types';
import styles from '@/site/site.module.css';
import admin from './admin.module.css';
import { optionsWith, type FormField, type FormValues } from './review-form';

type Action = (previous: FlagState, form: FormData) => Promise<FlagState>;

function Reason({ id, state, label }: { id: string; state: FlagState; label: string }) {
  return (
    <div className={styles.field}>
      <label htmlFor={id}>{label}</label>
      <textarea id={id} name="reason" rows={2} maxLength={2000} defaultValue={state?.reason ?? ''} />
    </div>
  );
}

const Problem = ({ state }: { state: FlagState }) =>
  state && (
    <p role="alert" className={styles.error}>
      {state.error}
    </p>
  );

/** The reason for turning a flag down. The page binds the flag id into `action`. */
export function DismissForm({ action }: { action: Action }) {
  const [state, formAction, pending] = useActionState(action, null);
  const id = useId();
  return (
    <form action={formAction} className={`${styles.form} ${admin.form}`}>
      <Reason id={`${id}-reason`} state={state} label="Why the call stays as it is" />
      <Problem state={state} />
      <div className={admin.actions}>
        <button type="submit" className={`${styles.button} ${admin.secondary}`} disabled={pending}>
          Dismiss the flag
        </button>
      </div>
    </form>
  );
}

/**
 * The call's fields, editable, with the reason for the correction. A field left as it is changes nothing; a field
 * emptied is cleared. The page binds the flag id into `action`.
 */
export function UpholdForm({ action, initial, personName, assetName }: { action: Action; initial: FormValues; personName: string; assetName: string | null }) {
  const [state, formAction, pending] = useActionState(action, null);
  const id = useId();
  // After a refused decision the form shows what was typed, not what was stored.
  const value = (k: FormField) => state?.values?.[k] ?? initial[k];

  const text = (k: FormField, label: string, opts: { hint?: string; area?: boolean } = {}) => (
    <div className={styles.field}>
      <label htmlFor={`${id}-${k}`}>{label}</label>
      {opts.area ? (
        <textarea id={`${id}-${k}`} name={k} rows={3} defaultValue={value(k)} aria-describedby={opts.hint ? `${id}-h-${k}` : undefined} />
      ) : (
        <input id={`${id}-${k}`} name={k} type="text" defaultValue={value(k)} aria-describedby={opts.hint ? `${id}-h-${k}` : undefined} />
      )}
      {opts.hint && (
        <p id={`${id}-h-${k}`} className={styles.hint}>
          {opts.hint}
        </p>
      )}
    </div>
  );
  // Keyed by its value, so a refused decision keeps the choice (see ReviewForm).
  const choice = (k: FormField, label: string, options: readonly string[]) => (
    <div className={styles.field}>
      <label htmlFor={`${id}-${k}`}>{label}</label>
      <select key={value(k)} id={`${id}-${k}`} name={k} defaultValue={value(k)}>
        <option value="">(none)</option>
        {optionsWith(options, value(k)).map((o) => (
          <option key={o} value={o}>
            {o.replaceAll('_', ' ')}
          </option>
        ))}
      </select>
    </div>
  );

  return (
    <form action={formAction} className={`${styles.form} ${admin.form}`}>
      <fieldset>
        <legend className={styles.srOnly}>Call fields</legend>
        {text('personId', 'Person ID', { hint: `Now: ${personName}` })}
        {text('assetId', 'Asset ID', { hint: assetName ? `Now: ${assetName}` : 'No asset set.' })}
        {choice('type', 'Type', CALL_TYPES)}
        {choice('direction', 'Direction', DIRECTIONS)}
        {text('madeAt', 'Made at (UTC)', { hint: 'Like 2025-01-10T16:00:00Z.' })}
        {text('targetValue', 'Target value')}
        {text('deadline', 'Deadline', { hint: 'Like 2026-01-31.' })}
        {text('claimText', 'Claim text', { area: true })}
        {text('resolutionTest', 'Resolution test', { area: true })}
        {text('claimTopic', 'Claim topic')}
        {choice('notScorableReason', 'Not scorable because', NOT_SCORABLE_REASONS)}
      </fieldset>
      <Reason id={`${id}-reason`} state={state} label="What was wrong (shown in the public change log)" />
      <Problem state={state} />
      <div className={admin.actions}>
        <button type="submit" className={styles.button} disabled={pending}>
          Uphold the flag and correct the call
        </button>
      </div>
    </form>
  );
}
