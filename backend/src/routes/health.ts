import type { HealthResponse } from '../../../shared/contracts/health';

export function health(expected: string | undefined, revision: string | undefined): HealthResponse {
  return { status: 'ok', ...(expected && /^[0-9a-f]{40}$/.test(expected) && { revisionMatches: expected === revision }) };
}
