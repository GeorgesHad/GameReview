import { z } from 'zod/mini';

export const healthPath = '/api/v1/health';

export const healthResponse = z.object({
  status: z.literal('ok'),
  revisionMatches: z.optional(z.boolean()),
});

export type AppEnvironment = 'local' | 'dev' | 'prod';
export type HealthResponse = z.infer<typeof healthResponse>;
