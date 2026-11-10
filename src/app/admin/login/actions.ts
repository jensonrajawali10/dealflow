'use server';

import { redirect } from 'next/navigation';
import { logIn } from '@/admin/session';

export type LoginState = { error: string } | null;

/** The login form's server action. One generic message for every failure; the password is never echoed back. */
export async function login(_previous: LoginState, form: FormData): Promise<LoginState> {
  const password = form.get('password');
  if (typeof password !== 'string' || !(await logIn(password))) return { error: 'That did not work. Check the password and try again.' };
  redirect('/admin/review');
}
