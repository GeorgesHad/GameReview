import { createClient } from '@supabase/supabase-js';
import { publishableKey, supabaseUrl } from './config';

if (!supabaseUrl || !publishableKey) throw new Error('Application sign-in is not configured.');
const authStorageKey = 'football-review-app-auth';

export const appAuth = createClient(supabaseUrl, publishableKey, {
  auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false, storage: window.sessionStorage, storageKey: authStorageKey },
});

export async function signOut() {
  const { error } = await appAuth.auth.signOut({ scope: 'local' });
  if (error) {
    // Clear this tab even when the provider could not revoke the refresh token.
    window.sessionStorage.removeItem(authStorageKey);
    window.location.replace('/app');
  }
}

export class ApplicationRequestError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) { super(message); }
}

export async function applicationResponse(path: string, init: RequestInit = {}) {
  const { data: { session } } = await appAuth.auth.getSession();
  if (!session) throw new ApplicationRequestError(401, 'Your session ended. Sign in again.');
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${session.access_token}`);
  if (init.body) headers.set('Content-Type', 'application/json');
  const response = await fetch(`/api/v1${path}`, { ...init, headers, cache: 'no-store' });
  if (response.status === 401 && !init.signal?.aborted) {
    const latest = await appAuth.auth.getSession();
    if (latest.data.session?.access_token === session.access_token) await signOut();
    throw new ApplicationRequestError(401, 'Your session ended. Sign in again.');
  }
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    const requestId = response.headers.get('X-Request-ID');
    const message = data?.error?.message ?? 'The request failed. Try again.';
    throw new ApplicationRequestError(response.status, requestId ? `${message} Request ID: ${requestId}.` : message, data?.error?.code);
  }
  return response;
}

export async function applicationApi<T>(path: string, init: RequestInit = {}) {
  const response = await applicationResponse(path, init);
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}
