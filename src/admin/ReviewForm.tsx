'use client';

import { useActionState, useState } from 'react';
import type { DecisionState } from '@/app/admin/review/actions';
import styles from '@/site/site.module.css';
import admin from './admin.module.css';
import { optionsWith, type FormField, type FormValues } from './review-form';

type Action = (previous: DecisionState, form: FormData) => Promise<DecisionState>;

const TYPES = ['stance', 'target', 'claim', 'trade'];
const DIRECTIONS = ['bullish', 'bearish', 'hold'];
const CONFIDENCES = ['high', 'medium', 'low'];
const REASONS = [
  'vague',
  'conditional',
  'untestable',
  'hold_without_stance',
  'late_target',
  'revision',
  'no_price_data',
  'same_day_reversal',
  'closing_trade',
  'split',
  'withdrawn',
];

/** The draft's fields, editable, with the three decisions. The page binds the draft id into `action`. */
export function ReviewForm({
  action,
  initial,
  personName,
  assetName,
}: {
  action: Action;
  initial: FormValues;
  personName: string | null;
  assetName: string | null;
}) {
  const [state, formAction, pending] = useActionState(action, null);
  // After a refused decision the form shows what was typed, not what was stored.
  const value = (k: FormField) => state?.values[k] ?? initial[k];
  // The type as the reviewer last chose it: the moved-deadline box shows only for a claim.
  const [chosenType, setChosenType] = useState<string | null>(null);
  const type = chosenType ?? value('type');

  const text = (k: FormField, label: string, opts: { hint?: string; area?: boolean } = {}) => (
    <div className={styles.field}>
      <label htmlFor={`f-${k}`}>{label}</label>
      {opts.area ? (
        <textarea id={`f-${k}`} name={k} rows={3} defaultValue={value(k)} aria-describedby={opts.hint ? `h-${k}` : undefined} />
      ) : (
        <input id={`f-${k}`} name={k} type="text" defaultValue={value(k)} aria-describedby={opts.hint ? `h-${k}` : undefined} />
      )}
      {opts.hint && (
        <p id={`h-${k}`} className={styles.hint}>
          {opts.hint}
        </p>
      )}
    </div>
  );
  // The select is keyed by its value: React doesn't move a select to a new defaultValue after the form resets, so a
  // refused decision would lose the choice.
  const choice = (k: FormField, label: string, options: string[], onChoose?: (chosen: string) => void) => (
    <div className={styles.field}>
      <label htmlFor={`f-${k}`}>{label}</label>
      <select key={value(k)} id={`f-${k}`} name={k} defaultValue={value(k)} onChange={onChoose && ((e) => onChoose(e.target.value))}>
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
        <legend className={styles.srOnly}>Draft fields</legend>
        {text('personId', 'Person ID', { hint: personName ? `Now: ${personName}` : 'No person set.' })}
        {text('assetId', 'Asset ID', { hint: assetName ? `Now: ${assetName}` : 'No asset set.' })}
        {choice('type', 'Type', TYPES, setChosenType)}
        {choice('direction', 'Direction', DIRECTIONS)}
        {text('madeAt', 'Made at (UTC)', { hint: 'Like 2025-01-10T16:00:00Z.' })}
        {text('targetValue', 'Target value')}
        {text('deadline', 'Deadline', { hint: 'Like 2026-01-31.' })}
        {text('claimText', 'Claim text', { area: true })}
        {text('resolutionTest', 'Resolution test', { area: true })}
        {text('claimTopic', 'Claim topic')}
        {type === 'claim' ? (
          <label className={admin.check}>
            <input
              key={value('deadlineMoved')}
              type="checkbox"
              name="deadlineMoved"
              value="true"
              defaultChecked={value('deadlineMoved') === 'true'}
            />
            This statement moves the deadline of an earlier promise
          </label>
        ) : (
          // Not a claim: the stored value is sent back as it is.
          <input type="hidden" name="deadlineMoved" value={value('deadlineMoved')} />
        )}
        {choice('notScorableReason', 'Not scorable because', REASONS)}
        {choice('confidence', 'Confidence', CONFIDENCES)}
      </fieldset>
      <fieldset>
        <legend>Source</legend>
        {text('outlet', 'Outlet')}
        {text('url', 'Source URL')}
        {text('archivedUrl', 'Archived URL')}
        {text('publishedAt', 'Published at (UTC)', { hint: 'Like 2025-01-10T16:00:00Z.' })}
        {text('excerpt', 'Exact quote (at most 2 sentences)', { area: true })}
      </fieldset>
      <div className={styles.field}>
        <label htmlFor="f-note">Note (optional)</label>
        <textarea id="f-note" name="note" rows={2} maxLength={2000} defaultValue={state?.note ?? ''} />
      </div>
      {state && (
        <p role="alert" className={styles.error}>
          {state.error}
        </p>
      )}
      <div className={admin.actions}>
        <button type="submit" name="decision" value="approve" className={styles.button} disabled={pending}>
          Approve
        </button>
        <button type="submit" name="decision" value="fix" className={`${styles.button} ${admin.secondary}`} disabled={pending}>
          Save fix and publish
        </button>
        <button type="submit" name="decision" value="reject" className={`${styles.button} ${admin.danger}`} disabled={pending}>
          Reject
        </button>
      </div>
    </form>
  );
}
