'use server';

import { redirect } from 'next/navigation';
import { getDraftDetail, jobStatus, nextWaitingId } from '@/admin/queries';
import { parsePatch, readValues, type FormValues } from '@/admin/review-form';
import { logOut, requireAdmin } from '@/admin/session';
import { CallValidationError, type Conn } from '@/core/calls';
import { UnknownPersonError, DraftNotPublishableError, IncompleteDraftError } from '@/review/publish';
import { DraftNotReviewableError, InvalidReviewError, reviewDraft } from '@/review/review';
import { finalizeJob } from '@/review/sampling';
import { siteDb } from '@/site/db';

export type DecisionState = { error: string; values: FormValues; note: string } | null;

const DECISIONS = ['approve', 'fix', 'reject'] as const;
const NOTE_MAX = 2000;

/** Errors that say what is wrong with the draft in words a reviewer can act on; anything else is a real failure and is thrown. */
const KNOWN = [UnknownPersonError, DraftNotPublishableError, IncompleteDraftError, DraftNotReviewableError, InvalidReviewError, CallValidationError];

/**
 * The review form's server action (the draft id is bound by the page). Checks the admin session itself, since an
 * action can be called without the page. A refused decision comes back as a message with what was typed; a made
 * one goes to the job's next draft, or back to the queue when none is left. Judging the last sampled draft of a job
 * that is waiting for review also finalizes the job.
 */
export async function decideDraft(draftId: number, _previous: DecisionState, form: FormData): Promise<DecisionState> {
  await requireAdmin();
  const values = readValues(form);
  const note = String(form.get('note') ?? '').slice(0, NOTE_MAX);
  const back = (error: string): DecisionState => ({ error, values, note });

  const decision = DECISIONS.find((d) => d === form.get('decision'));
  if (!decision) return back('Choose Approve, Save fix and publish, or Reject.');
  let patch: Parameters<typeof reviewDraft>[3];
  if (decision === 'fix') {
    const parsed = parsePatch(values);
    if (!parsed.ok) return back(parsed.error);
    patch = parsed.patch;
  }

  const db = siteDb();
  const jobId = await jobOf(draftId);
  try {
    // One transaction: the last sampled draft of a job in review closes the job (a clean sample publishes the rest, a
    // bad one sends it back), and if closing fails the decision is undone too, so the reviewer can simply decide again.
    const conn: Conn = db;
    await conn.transaction(async (tx) => {
      await reviewDraft(tx, draftId, decision, patch, note);
      if (jobId !== null && (await jobStatus(tx, jobId)) === 'awaiting_review') await finalizeJob(tx, jobId);
    });
  } catch (err) {
    if (KNOWN.some((known) => err instanceof known)) return back((err as Error).message);
    throw err;
  }
  // An approved or fixed draft that ends up discarded matched a call that was taken down (publishDraft): not a success.
  if (decision !== 'reject' && (await getDraftDetail(db, draftId))?.draft.status === 'discarded') return back('Nothing was published: this draft matches a call that was taken down, so it was set aside. Open the queue for the next draft.');
  const next = await nextWaitingId(db, jobId);
  redirect(next === null ? '/admin/review' : `/admin/review/${next}`);
}

/** Ends the admin session and goes to the login page. */
export async function logout(): Promise<void> {
  await requireAdmin();
  await logOut();
  redirect('/admin/login');
}

async function jobOf(draftId: number): Promise<number | null> {
  return (await getDraftDetail(siteDb(), draftId))?.draft.jobId ?? null;
}
