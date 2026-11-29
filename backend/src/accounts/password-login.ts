import type { PasswordSession } from '../../../shared/contracts/accounts';
import { ApiError } from '../error';
import { serverHeaders, supabaseFetch } from './supabase';
import type { AuthConfig } from './supabase';

export const internalAddress = (username: string) => `user-${username}@login.gamereview.invalid`;

export async function passwordLogin(config: AuthConfig, username: string, password: string, trustedIp?: string): Promise<PasswordSession> {
  const mapping = await supabaseFetch(new URL(`${config.url}/rest/v1/rpc/app_login_identity`), {
    method: 'POST', headers: serverHeaders(config.secretKey), body: JSON.stringify({ p_username: username }),
  });
  if (!mapping.ok) throw new ApiError(502, 'USERNAME_LOOKUP_FAILED', 'Sign-in is unavailable. Try again later.');
  const identity = await mapping.json() as { email: string; userId: string } | null;
  // Unknown usernames also go through Auth's password endpoint. Both outcomes
  // surface the same error and remain subject to Supabase rate limits.
  const headers: Record<string, string> = { apikey: config.publishableKey, 'Content-Type': 'application/json' };
  if (trustedIp && config.secretKey.startsWith('sb_secret_')) {
    headers.apikey = config.secretKey;
    headers.Authorization = `Bearer ${config.secretKey}`;
    headers['Sb-Forwarded-For'] = trustedIp;
  }
  const response = await supabaseFetch(new URL(`${config.url}/auth/v1/token?grant_type=password`), {
    method: 'POST', headers, body: JSON.stringify({ email: identity?.email ?? 'unmapped@login.gamereview.invalid', password }),
  });
  if (response.status === 429) throw new ApiError(429, 'AUTH_RATE_LIMIT', 'Too many sign-in attempts. Wait and try again.');
  if (response.status >= 500 || (response.status >= 300 && response.status < 400)) {
    throw new ApiError(502, 'PASSWORD_LOGIN_FAILED', 'Sign-in is unavailable. Try again later.');
  }
  const data = await response.json().catch(() => null);
  if (!response.ok || !identity || data?.user?.id !== identity.userId) {
    throw new ApiError(401, 'INVALID_CREDENTIALS', 'Sign-in failed. Check your username and password.');
  }
  if (typeof data.access_token !== 'string' || typeof data.refresh_token !== 'string') {
    throw new ApiError(502, 'PASSWORD_LOGIN_FAILED', 'Sign-in is unavailable. Try again later.');
  }
  return { access_token: data.access_token, refresh_token: data.refresh_token };
}
