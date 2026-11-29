import type { SupabaseClient } from '@supabase/supabase-js';
import { signIn } from '../../../shared/contracts/accounts';
import type { PasswordSession } from '../../../shared/contracts/accounts';

export async function signInWithUsername(client: SupabaseClient, username: string, password: string) {
  const credentials = signIn.safeParse({ username, password });
  if (!credentials.success) throw new Error('Enter a valid username and your password.');
  const response = await fetch('/api/v1/auth/password', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(credentials.data), cache: 'no-store',
  });
  if (!response.ok) {
    const detail = await response.json().catch(() => null);
    throw new Error(detail?.error?.message ?? 'Sign-in is unavailable. Try again later.');
  }
  const session = await response.json() as PasswordSession;
  const { error } = await client.auth.setSession(session);
  if (error) throw new Error('Could not start your session. Sign in again.');
}
