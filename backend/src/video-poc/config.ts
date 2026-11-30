import { defaultVideoBudget, maxVideoBudget } from '../../../shared/contracts/video-poc';

export type VideoBindings = {
  SUPABASE_URL?: string;
  SUPABASE_PUBLISHABLE_KEY?: string;
  SUPABASE_SERVER_SECRET_KEY?: string;
  VIDEO_POC_TEAM_ID?: string;
  VIDEO_POC_LIMIT_BYTES?: string | number;
  MATCH_STORAGE_LIMIT_BYTES?: string | number;
  R2_ACCOUNT_ID?: string;
  R2_BUCKET_NAME?: string;
  R2_ACCESS_KEY_ID?: string;
  R2_SECRET_ACCESS_KEY?: string;
};

export function storageLimit(env: VideoBindings, environment: string) {
  const limit = Number((environment === 'prod' ? env.MATCH_STORAGE_LIMIT_BYTES : env.VIDEO_POC_LIMIT_BYTES) ?? (environment === 'prod' ? 9_500_000_000 : defaultVideoBudget));
  return Number.isSafeInteger(limit) && limit >= 1 && limit <= maxVideoBudget ? limit : null;
}

export function r2Config(env: VideoBindings) {
  const { R2_ACCOUNT_ID: account, R2_BUCKET_NAME: bucket, R2_ACCESS_KEY_ID: accessKeyId, R2_SECRET_ACCESS_KEY: secretAccessKey } = env;
  if (!account || !/^[\da-f]{32}$/i.test(account) || !bucket || !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket) ||
      !accessKeyId || !secretAccessKey) return null;
  return { account, bucket, accessKeyId, secretAccessKey };
}

export function legacyLabConfig(env: VideoBindings) {
  const { SUPABASE_URL: url, SUPABASE_PUBLISHABLE_KEY: publishableKey, SUPABASE_SERVER_SECRET_KEY: secretKey, VIDEO_POC_TEAM_ID: team } = env;
  const r2 = r2Config(env);
  const limit = storageLimit(env, 'dev');
  if (!url || !/^https:\/\/[a-z0-9-]+\.supabase\.co$/.test(url) || !publishableKey || !secretKey ||
      !team || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(team) || !r2 || !limit) return null;
  return { url, publishableKey, secretKey, team: team.toLowerCase(), ...r2, limit };
}

export type R2Config = NonNullable<ReturnType<typeof r2Config>>;
export type LegacyLabConfig = NonNullable<ReturnType<typeof legacyLabConfig>>;
