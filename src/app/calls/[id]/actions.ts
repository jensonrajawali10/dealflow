'use server';

import { refresh } from 'next/cache';
import { headers } from 'next/headers';
import { visitorOf } from '@/core/visitor';
import { siteDb } from '@/site/db';
import { submitFlag, type FlagResult } from '@/site/queries';

/**
 * The flag form's server action (the call id is bound by the page). Stores an open flag through submitFlag (which applies the
 * caps), then re-renders the page so the call shows "Under review". The email is stored for reviewers and never shown.
 */
export async function flagCall(callId: number, _previous: FlagResult | null, form: FormData): Promise<FlagResult> {
  const email = String(form.get('email') ?? '');
  const reason = String(form.get('reason') ?? '');
  // Without SESSION_SECRET there is no safe way to keep who sent it: no visitor is stored and only the per-call cap applies.
  const secret = process.env.SESSION_SECRET;
  const visitor = secret ? visitorOf(await headers(), secret) : null;
  const result = await submitFlag(siteDb(), { callId, email, reason }, { visitor });
  if (result.ok) {
    refresh();
    return result;
  }
  // The typed values go back to the submitter only, so a rejected form keeps them; they are never stored or rendered into the page.
  return { ...result, values: { email, reason } };
}
