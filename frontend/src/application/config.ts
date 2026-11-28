import { publishableKey as devKey, supabaseUrl as devUrl } from '../video-poc/config';

export const supabaseUrl = (import.meta.env.VITE_APP_SUPABASE_URL as string | undefined) || devUrl;
export const publishableKey = (import.meta.env.VITE_APP_SUPABASE_PUBLISHABLE_KEY as string | undefined) || devKey;
export const applicationEnabled = !!(supabaseUrl && publishableKey);
