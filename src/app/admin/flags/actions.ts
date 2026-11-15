'use server';

import { redirect } from 'next/navigation';
import { AdminActionError, dismissFlag, upholdFlag } from '@/admin/actions';
import { callPatchOf, parsePatch, readValues, type FormValues } from '@/admin/review-form';
import { requireAdmin } from '@/admin/session';
import { siteDb } from '@/site/db';

/** What a refused decision sends back: the message, the reason as typed and, for a correction, the fields as typed. */
export type FlagState = { error: string; reason: string; values?: FormValues } | null;

/** Dismisses the flag (the id is bound by the page). Checks the admin session itself. */
export async function dismissFlagAction(flagId: number, _previous: FlagState, form: FormData): Promise<FlagState> {
  await requireAdmin();
  const reason = String(form.get('reason') ?? '');
  try {
    await dismissFlag(siteDb(), flagId, reason);
  } catch (err) {
    if (err instanceof AdminActionError) return { error: err.message, reason };
    throw err;
  }
  redirect('/admin/flags');
}

/**
 * Upholds the flag with the correction the form asks for (the id is bound by the page). Only the fields the form sent
 * are corrected; one sent blank is cleared. Checks the admin session itself.
 */
export async function upholdFlagAction(flagId: number, _previous: FlagState, form: FormData): Promise<FlagState> {
  await requireAdmin();
  const reason = String(form.get('reason') ?? '');
  const values = readValues(form);
  const parsed = parsePatch(values);
  if (!parsed.ok) return { error: parsed.error, reason, values };
  try {
    await upholdFlag(siteDb(), flagId, callPatchOf(parsed.patch, form), reason);
  } catch (err) {
    if (err instanceof AdminActionError) return { error: err.message, reason, values };
    throw err;
  }
  redirect('/admin/flags');
}
