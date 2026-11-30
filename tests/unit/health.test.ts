import { describe, expect, it, vi } from 'vitest';
import app from '../../backend/src';
import { healthPath, healthResponse } from '../../shared/contracts/health';

describe('Worker health API', () => {
  it('returns an uncached health response with a server-generated request ID', async () => {
    const response = await app.request(healthPath, { headers: { 'X-Request-ID': 'untrusted' } }, { APP_ENV: 'local' });

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
    expect(healthResponse.parse(await response.json())).toEqual({
      status: 'ok',
    });
  });

  it('checks the requested deployment tag without returning internal metadata', async () => {
    const log = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      const sha = 'a'.repeat(40);
      const env = { APP_ENV: 'dev', WORKER_VERSION: { id: 'version-1', tag: sha }, SECRET: 'private' } as const;
      const response = await app.request(`${healthPath}?untrusted=private`, { headers: { 'X-Expected-Revision': sha } }, env);
      expect(await response.json()).toEqual({ status: 'ok', revisionMatches: true });
      const stale = await app.request(healthPath, { headers: { 'X-Expected-Revision': 'b'.repeat(40) } }, env);
      expect(await stale.json()).toEqual({ status: 'ok', revisionMatches: false });
      expect(await (await app.request(healthPath, {}, env)).json()).toEqual({ status: 'ok' });
      const entry = log.mock.calls[0]?.[0];
      expect(entry).toMatchObject({ event: 'api.request', route: healthPath, status: 200 });
      expect(JSON.stringify(entry)).not.toContain('private');
    } finally {
      log.mockRestore();
    }
  });

  it('classifies unexpected exceptions without logging provider data or secrets', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const response = await app.request(healthPath, {}, {
        APP_ENV: 'dev',
        get WORKER_VERSION(): never { throw new SyntaxError('sensitive provider payload'); },
      });
      expect(response.status).toBe(500);
      expect(log).toHaveBeenCalledWith({
        event: 'api.error', requestId: response.headers.get('x-request-id'), route: healthPath,
        method: 'GET', status: 500, code: 'INTERNAL_ERROR', exceptionType: 'SyntaxError', durationMs: expect.any(Number),
      });
      expect(JSON.stringify(log.mock.calls)).not.toContain('sensitive provider payload');
    } finally {
      log.mockRestore();
    }
  });

  it('returns a structured 404 without reflecting the request path', async () => {
    const response = await app.request('/api/v1/unknown', {}, { APP_ENV: 'local' });

    expect(response.status).toBe(404);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      error: { code: 'NOT_FOUND', message: 'API route not found.', requestId: response.headers.get('x-request-id') },
    });
  });
});
