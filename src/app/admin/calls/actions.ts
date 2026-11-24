'use server';

import { redirect } from 'next/navigation';
import { AdminActionError, putBack, takeDown } from '@/admin/actions';
import { parseCallRef } from '@/admin/call-ref';
import { getAdminCall } from '@/admin/queries';
import { requireAdmin } from '@/admin/session';
import { siteDb } from '@/site/db';

/** What a refused step sends back: the message, and the text as typed. */
export type CallState = { error: string; value: string } | null;

/** The "Find a call" form: goes to the admin page of the call a number or a public call address names. */
export async function findCallAction(_previous: CallState, form: FormData): Promise<CallState> {
  await requireAdmin();
  const value = String(form.get('call') ?? '');
  const id = parseCallRef(value);
  if (id === null) return { error: 'Type a call number, or a call address like /calls/123.', value };
  if (!(await getAdminCall(siteDb(), id))) return { error: `There is no call ${id}.`, value };
  redirect(`/admin/calls/${id}`);
}

/**
 * Takes the call down (the id is bound by the page) and stays on its admin page, which shows what happened. Checks
 * the admin session itself.
 */
export async function takeDownAction(callId: number, _previous: CallState, form: FormData): Promise<CallState> {
  await requireAdmin();
  const value = String(form.get('reason') ?? '');
  try {
    await takeDown(siteDb(), callId, value);
  } catch (err) {
    if (err instanceof AdminActionError) return { error: err.message, value };
    throw err;
  }
  redirect(`/admin/calls/${callId}?result=down`);
}

/** Puts the call back (the id is bound by the page) and stays on its admin page. Checks the admin session itself. */
export async function putBackAction(callId: number, _previous: CallState, form: FormData): Promise<CallState> {
  await requireAdmin();
  const value = String(form.get('reason') ?? '');
  try {
    await putBack(siteDb(), callId, value);
  } catch (err) {
    if (err instanceof AdminActionError) return { error: err.message, value };
    throw err;
  }
  redirect(`/admin/calls/${callId}?result=up`);
}
