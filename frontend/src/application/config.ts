// DEV deployments still supply the original public build variable names.
export const supabaseUrl = (import.meta.env.VITE_APP_SUPABASE_URL || import.meta.env.VITE_VIDEO_POC_SUPABASE_URL) as string | undefined;
export const publishableKey = (import.meta.env.VITE_APP_SUPABASE_PUBLISHABLE_KEY || import.meta.env.VITE_VIDEO_POC_SUPABASE_PUBLISHABLE_KEY) as string | undefined;
export const applicationEnabled = !!(supabaseUrl && publishableKey);
