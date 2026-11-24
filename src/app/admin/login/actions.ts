'use server';

import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { attemptLogin, BLOCKED_MESSAGE } from '@/admin/login-limit';
import { adminConfig, logIn } from '@/admin/session';
import { visitorOf } from '@/core/visitor';
import { siteDb } from '@/site/db';

export type LoginState = { error: string } | null;

const GENERIC_ERROR = 'That did not work. Check the password and try again.';

/**
 * The login form's server action. One generic message for a wrong password (never echoed back); a visitor who has
 * failed too often is stopped before the password is looked at (see login-limit.ts). While the admin area is
 * closed nothing is recorded.
 */
export async function login(_previous: LoginState, form: FormData): Promise<LoginState> {
  const config = adminConfig();
  const password = form.get('password');
  if (!config || typeof password !== 'string') return { error: GENERIC_ERROR };
  const outcome = await attemptLogin(siteDb(), visitorOf(await headers(), config.secret), () => logIn(password));
  if (outcome === 'blocked') return { error: BLOCKED_MESSAGE };
  if (outcome === 'wrong') return { error: GENERIC_ERROR };
  redirect('/admin/review');
}
