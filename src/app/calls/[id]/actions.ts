'use server';

import { refresh } from 'next/cache';
import { siteDb } from '@/site/db';
import { submitFlag, type FlagResult } from '@/site/queries';

/**
 * The flag form's server action (the call id is bound by the page). Stores an open flag through submitFlag, then
 * re-renders the page so the call shows "Under review". The email is stored for reviewers and never shown.
 */
export async function flagCall(callId: number, _previous: FlagResult | null, form: FormData): Promise<FlagResult> {
  const email = String(form.get('email') ?? '');
  const reason = String(form.get('reason') ?? '');
  const result = await submitFlag(siteDb(), { callId, email, reason });
  if (result.ok) {
    refresh();
    return result;
  }
  // The typed values go back to the submitter only, so a rejected form keeps them; they are never stored or rendered into the page.
  return { ...result, values: { email, reason } };
}
