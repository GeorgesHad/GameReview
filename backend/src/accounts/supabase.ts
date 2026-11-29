import { entityId } from '../../../shared/contracts/accounts';
import { ApiError } from '../error';

export type AuthConfig = { url: string; publishableKey: string; secretKey: string };

export async function supabaseFetch(url: URL, init: RequestInit) {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(12_000), redirect: 'manual' });
  } catch (cause) {
    throw new ApiError(502, 'SUPABASE_UNAVAILABLE', 'The database or sign-in service is unreachable. Try again.', { cause });
  }
}

function subject(token: string, issuer: string): string | undefined {
  const payload = token.split('.')[1];
  if (!payload) return;
  try {
    const claims = JSON.parse(atob(payload.replaceAll('-', '+').replaceAll('_', '/')));
    const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (claims.iss === issuer && audience.includes('authenticated') && claims.is_anonymous !== true &&
        typeof claims.exp === 'number' && claims.exp > Date.now() / 1000 && entityId.safeParse(claims.sub).success) {
      return claims.sub;
    }
  } catch {
    return;
  }
}

export async function verifySupabaseUser(config: AuthConfig, authorization: string | undefined) {
  const token = authorization && /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(authorization)?.[1];
  const userId = token && token.length <= 8192 ? subject(token, `${config.url}/auth/v1`) : undefined;
  const unauthenticated = new ApiError(401, 'SIGN_IN_REQUIRED', 'Sign in with a valid account.');
  if (!userId || !token) throw unauthenticated;

  // Supabase Auth verifies the signature and identity. Claims only constrain it.
  const auth = await supabaseFetch(new URL(`${config.url}/auth/v1/user`), {
    headers: { apikey: config.publishableKey, Authorization: `Bearer ${token}` },
  });
  if ([400, 401, 403, 422].includes(auth.status)) throw unauthenticated;
  if (!auth.ok) throw new ApiError(502, 'SUPABASE_AUTH_FAILED', 'Sign-in could not be verified. Try again.');
  const user = await auth.json().catch(() => null) as { id?: string; is_anonymous?: boolean } | null;
  if (!user) throw new ApiError(502, 'SUPABASE_AUTH_FAILED', 'Sign-in could not be verified. Try again.');
  if (user.id !== userId || user.is_anonymous === true) throw unauthenticated;
  return userId;
}

export function serverHeaders(secret: string) {
  const headers: Record<string, string> = { apikey: secret, 'Content-Type': 'application/json' };
  // The gateway maps modern sb_secret_ keys from apikey. Legacy keys are JWTs.
  if (secret.startsWith('eyJ')) headers.Authorization = `Bearer ${secret}`;
  return headers;
}
