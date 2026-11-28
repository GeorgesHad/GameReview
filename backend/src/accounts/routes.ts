import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { Context, MiddlewareHandler } from 'hono';
import type { ZodMiniType } from 'zod/mini';
import { createPlayer, entityId, linkPlayer, resetPassword, updateMember } from '../../../shared/contracts/accounts';
import { ApiError } from '../error';
import type { AppEnv } from '../types';
import { AccountsRepository } from './repository';
import { verifySupabaseUser } from './supabase';

const authenticate: MiddlewareHandler<AppEnv> = async (context, next) => {
  const { SUPABASE_URL: url, SUPABASE_PUBLISHABLE_KEY: publishableKey, SUPABASE_SERVER_SECRET_KEY: secretKey } = context.env;
  if (!url || !/^https:\/\/[a-z0-9-]+\.supabase\.co$/.test(url) || !publishableKey || !secretKey) {
    throw new ApiError(503, 'ACCOUNTS_UNCONFIGURED', 'Team sign-in is not configured on this Worker.');
  }
  const config = { url, publishableKey, secretKey };
  const actor = await verifySupabaseUser(config, context.req.header('Authorization'));
  context.set('accounts', new AccountsRepository(config, actor));
  await next();
};

const limitedBody = bodyLimit({
  maxSize: 4096,
  onError: () => { throw new ApiError(413, 'REQUEST_TOO_LARGE', 'The account request is too large.'); },
});

function id(value: string) {
  const parsed = entityId.safeParse(value);
  if (!parsed.success) throw new ApiError(422, 'INVALID_ID', 'Enter a valid team, user or membership ID.');
  return parsed.data.toLowerCase();
}

async function input<T>(context: Context<AppEnv>, schema: ZodMiniType<T>) {
  const value = schema.safeParse(await context.req.json().catch(() => null));
  if (!value.success) throw new ApiError(422, 'INVALID_INPUT', 'Check the fields and try again.');
  return value.data;
}

export const accountRoutes = new Hono<AppEnv>();
const roster = '/teams/:teamId/members';

accountRoutes.get('/me', authenticate, async (context) => context.json(await context.get('accounts').me()));
accountRoutes.get(roster, authenticate, async (context) => {
  const after = context.req.query('after');
  const rows = await context.get('accounts').roster(id(context.req.param('teamId')), after === undefined ? null : id(after));
  const members = rows.slice(0, 50);
  return context.json({ members, next: rows.length > 50 ? members.at(-1)!.id : null });
});
accountRoutes.post(roster, authenticate, limitedBody, async (context) => {
  const team = id(context.req.param('teamId'));
  const player = await input(context, createPlayer);
  const accounts = context.get('accounts');
  await accounts.checkCreation(team, player.playerCode);
  const user = await accounts.createIdentity(player.email, player.password);
  try {
    const memberId = await accounts.addPlayer(team, user, player, false);
    return context.json({ id: memberId }, 201);
  } catch (error) {
    // A lost database response can hide a successful link. Keep the identity
    // for operator reconciliation and never overwrite/delete an account here.
    throw new ApiError(502, 'PLAYER_LINK_UNCONFIRMED', 'The account was created but roster assignment was not confirmed. Refresh the roster and ask the owner to reconcile it.', { cause: error });
  }
});
accountRoutes.post(`${roster}/link`, authenticate, limitedBody, async (context) => {
  const team = id(context.req.param('teamId'));
  const player = await input(context, linkPlayer);
  const memberId = await context.get('accounts').addPlayer(team, id(player.userId), player, true);
  return context.json({ id: memberId }, 201);
});
accountRoutes.patch(`${roster}/:memberId`, authenticate, limitedBody, async (context) => {
  const member = await input(context, updateMember);
  await context.get('accounts').updateMember(id(context.req.param('teamId')), id(context.req.param('memberId')), member);
  return context.body(null, 204);
});
accountRoutes.post(`${roster}/:memberId/reset-password`, authenticate, limitedBody, async (context) => {
  const { password } = await input(context, resetPassword);
  const accounts = context.get('accounts');
  const { userId, lease } = await accounts.beginReset(id(context.req.param('teamId')), id(context.req.param('memberId')));
  // Leave the short lease in place for an ambiguous Auth failure.
  await accounts.setPassword(userId, password);
  try {
    await accounts.finishReset(userId, lease);
  } catch {
    console.warn({ event: 'accounts.reset_lease_cleanup', requestId: context.get('requestId') });
  }
  return context.body(null, 204);
});
