import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { Context, MiddlewareHandler } from 'hono';
import type { ZodMiniType } from 'zod/mini';
import { createMember, entityId, linkMember, resetPassword, saveCategory, updateMember, updateProfile } from '../../../shared/contracts/accounts';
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

function id(value: string | undefined) {
  const parsed = entityId.safeParse(value);
  if (!parsed.success) throw new ApiError(422, 'INVALID_ID', 'Enter a valid team, category, user or membership ID.');
  return parsed.data.toLowerCase();
}

async function input<T>(context: Context<AppEnv>, schema: ZodMiniType<T>) {
  const value = schema.safeParse(await context.req.json().catch(() => null));
  if (!value.success) throw new ApiError(422, 'INVALID_INPUT', 'Check the fields and try again.');
  return value.data;
}

export const accountRoutes = new Hono<AppEnv>();
const directory = '/teams/:teamId/members';
const categories = '/teams/:teamId/categories';
const category = `${categories}/:categoryId`;
const roster = `${category}/members`;

accountRoutes.get('/me', authenticate, async (context) => context.json(await context.get('accounts').me()));
accountRoutes.patch('/me', authenticate, limitedBody, async (context) => {
  const { displayName } = await input(context, updateProfile);
  await context.get('accounts').updateProfile(displayName);
  return context.body(null, 204);
});
accountRoutes.post(categories, authenticate, limitedBody, async (context) => {
  const { name } = await input(context, saveCategory);
  const categoryId = await context.get('accounts').saveCategory(id(context.req.param('teamId')), null, name);
  return context.json({ id: categoryId }, 201);
});
accountRoutes.patch(category, authenticate, limitedBody, async (context) => {
  const { name } = await input(context, saveCategory);
  await context.get('accounts').saveCategory(id(context.req.param('teamId')), id(context.req.param('categoryId')), name);
  return context.body(null, 204);
});

async function listMembers(context: Context<AppEnv>) {
  const after = context.req.query('after');
  const scope = context.req.param('categoryId');
  const rows = await context.get('accounts').roster(id(context.req.param('teamId')), scope === undefined ? null : id(scope), after === undefined ? null : id(after));
  const members = rows.slice(0, 50);
  return context.json({ members, next: rows.length > 50 ? members.at(-1)!.id : null });
}
accountRoutes.get(directory, authenticate, listMembers);
accountRoutes.get(roster, authenticate, listMembers);
accountRoutes.patch(`${directory}/:memberId`, authenticate, limitedBody, async (context) => {
  const member = await input(context, updateMember);
  await context.get('accounts').updateMember(id(context.req.param('teamId')), id(context.req.param('memberId')), member);
  return context.body(null, 204);
});
accountRoutes.post(roster, authenticate, limitedBody, async (context) => {
  const team = id(context.req.param('teamId'));
  const scope = id(context.req.param('categoryId'));
  const member = await input(context, createMember);
  const accounts = context.get('accounts');
  await accounts.checkProvisioning(team, scope, member.role);
  const user = await accounts.createIdentity(member.email, member.password);
  try {
    const memberId = await accounts.addMember(team, scope, user, member.displayName, member.role, false);
    return context.json({ id: memberId }, 201);
  } catch (error) {
    // A lost database response can hide a successful link. Keep the identity for owner reconciliation.
    throw new ApiError(502, 'PLAYER_LINK_UNCONFIRMED', 'The account was created but roster assignment was not confirmed. Refresh the roster and ask the owner to reconcile it.', { cause: error });
  }
});
accountRoutes.post(`${roster}/link`, authenticate, limitedBody, async (context) => {
  const member = await input(context, linkMember);
  const memberId = await context.get('accounts').addMember(id(context.req.param('teamId')), id(context.req.param('categoryId')),
    id(member.userId), member.displayName, 'player', true);
  return context.json({ id: memberId }, 201);
});
accountRoutes.patch(`${roster}/:memberId`, authenticate, limitedBody, async (context) => {
  const { displayName } = await input(context, updateProfile);
  await context.get('accounts').updateCategoryMember(id(context.req.param('teamId')), id(context.req.param('categoryId')),
    id(context.req.param('memberId')), displayName, false);
  return context.body(null, 204);
});
accountRoutes.delete(`${roster}/:memberId`, authenticate, async (context) => {
  await context.get('accounts').updateCategoryMember(id(context.req.param('teamId')), id(context.req.param('categoryId')),
    id(context.req.param('memberId')), null, true);
  return context.body(null, 204);
});

async function resetMemberPassword(context: Context<AppEnv>) {
  const { password } = await input(context, resetPassword);
  const accounts = context.get('accounts');
  const scope = context.req.param('categoryId');
  const { userId, lease } = await accounts.beginReset(id(context.req.param('teamId')), scope === undefined ? null : id(scope), id(context.req.param('memberId')));
  // Leave the short lease in place for an ambiguous Auth failure.
  await accounts.setPassword(userId, password);
  try {
    await accounts.finishReset(userId, lease);
  } catch {
    console.warn({ event: 'accounts.reset_lease_cleanup', requestId: context.get('requestId') });
  }
  return context.body(null, 204);
}
accountRoutes.post(`${roster}/:memberId/reset-password`, authenticate, limitedBody, resetMemberPassword);
accountRoutes.post(`${directory}/:memberId/reset-password`, authenticate, limitedBody, resetMemberPassword);
