'use server';

import { redirect } from 'next/navigation';
import { AdminActionError, resolveClaim } from '@/admin/actions';
import { requireAdmin } from '@/admin/session';
import { siteDb } from '@/site/db';

/** What a refused resolution sends back: the message, and the note as typed. */
export type ClaimState = { error: string; note: string } | null;

/**
 * The claim form's server action (the call id is bound by the page). Checks the admin session itself, since an action
 * can be called without the page. A refused resolution comes back as a message; a made one goes back to the list.
 */
export async function resolveClaimAction(callId: number, _previous: ClaimState, form: FormData): Promise<ClaimState> {
  await requireAdmin();
  const note = String(form.get('note') ?? '');
  const resolution = (['true', 'false'] as const).find((r) => r === form.get('resolution'));
  if (!resolution) return { error: 'Choose True or False.', note };
  try {
    await resolveClaim(siteDb(), callId, resolution, note);
  } catch (err) {
    if (err instanceof AdminActionError) return { error: err.message, note };
    throw err;
  }
  redirect('/admin/claims');
}
