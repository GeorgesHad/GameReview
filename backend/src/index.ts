import { Hono } from 'hono';
import type { Context } from 'hono';
import { requestId } from 'hono/request-id';
import { healthPath } from '../../shared/contracts/health';
import { videoPocPath } from '../../shared/contracts/video-poc';
import { accountRoutes } from './accounts/routes';
import { scheduledMaintenance } from './matches/lifecycle';
import { matchRoutes } from './matches/routes';
import { ApiError, exceptionType, sampleSuccess } from './error';
import { health } from './routes/health';
import type { AppEnv } from './types';
import { videoRoutes } from './video-poc/routes';

const app = new Hono<AppEnv>();

function routeName(context: Context<AppEnv>) {
  return context.req.path.startsWith(videoPocPath) ? videoPocPath
    : context.req.matchedRoutes.findLast((route) => route.method !== 'ALL')?.path ?? 'unmatched';
}

app.use(requestId({ headerName: '', generator: () => crypto.randomUUID() }));
app.use(async (context, next) => {
  const id = context.get('requestId');
  const start = performance.now();
  context.set('requestStarted', start);
  context.header('X-Request-ID', id);
  context.header('Cache-Control', 'no-store');
  await next();

  if (context.env.APP_ENV !== 'local' && context.res.ok &&
      (context.req.path === healthPath || sampleSuccess(id))) {
    console.info({ event: 'api.request', requestId: id, route: routeName(context), method: context.req.method,
      status: context.res.status, durationMs: Math.round(performance.now() - start) });
  }
});

app.get('/', (context) => context.redirect('/app', 302));
app.get(healthPath, (context) => context.json(health(context.req.header('X-Expected-Revision'), context.env.WORKER_VERSION?.tag)));
app.route(videoPocPath, videoRoutes);
app.route('/api/v1', accountRoutes);
app.route('/api/v1', matchRoutes);

app.notFound((context) => context.json({
  error: { code: 'NOT_FOUND', message: 'API route not found.', requestId: context.get('requestId') },
}, 404));

app.onError((error, context) => {
  const requestId = context.get('requestId');
  const known = error instanceof ApiError;
  const status = known ? error.status : 500;
  const code = known ? error.code : 'INTERNAL_ERROR';
  const message = known ? error.message : 'The request could not be completed.';
  if (context.env.APP_ENV !== 'local' || status >= 500) {
    const cause = known ? error.cause : error;
    const entry = { event: 'api.error', requestId, route: routeName(context), method: context.req.method,
      status, code, durationMs: Math.round(performance.now() - context.get('requestStarted')), ...(cause !== undefined && { exceptionType: exceptionType(cause) }) };
    if (status >= 500) console.error(entry);
    else if (code !== 'SIGN_IN_REQUIRED' || sampleSuccess(requestId)) console.warn(entry);
  }
  return context.json({ error: { code, message, requestId } }, status);
});

export default Object.assign(app, { scheduled: (_controller: unknown, env: AppEnv['Bindings']) => scheduledMaintenance(env) });
