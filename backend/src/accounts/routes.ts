import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { Context, MiddlewareHandler } from 'hono';
import type { ZodMiniType } from 'zod/mini';
import { assignPlayer, bulkPlayer, bulkPlayerNames, changeMemberCategories, changePlayerUsername, createMember, directorySearch, entityId, linkMember, resetPassword, rosterSearch, saveCategory, signIn, updateMember, updateProfile } from '../../../shared/contracts/accounts';
import { ApiError } from '../error';
import type { AppEnv } from '../types';
import { AccountsRepository } from './repository';
import { verifySupabaseUser } from './supabase';
import { internalAddress, passwordLogin } from './password-login';

export function authConfig(context: Context<AppEnv>) {
  const { SUPABASE_URL: url, SUPABASE_PUBLISHABLE_KEY: publishableKey, SUPABASE_SERVER_SECRET_KEY: secretKey } = context.env;
  if (!url || !/^https:\/\/[a-z0-9-]+\.supabase\.co$/.test(url) || !publishableKey || !secretKey) {
    throw new ApiError(503, 'ACCOUNTS_UNCONFIGURED', 'Team sign-in is not configured on this Worker.');
  }
  return { url, publishableKey, secretKey };
}

const authenticate: MiddlewareHandler<AppEnv> = async (context, next) => {
  const config = authConfig(context);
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

accountRoutes.post('/auth/password', limitedBody, async (context) => {
  const credentials = await input(context, signIn);
  const ip = context.req.header('CF-Connecting-IP');
  const trustedIp = context.env.APP_ENV !== 'local' && ip && /^[0-9a-f:.]{1,45}$/i.test(ip) ? ip : undefined;
  return context.json(await passwordLogin(authConfig(context), credentials.username, credentials.password, trustedIp));
});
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

accountRoutes.get(`${category}/dependencies`, authenticate, async (context) =>
  context.json(await context.get('accounts').removeCategory(id(context.req.param('teamId')), id(context.req.param('categoryId')), false)));
accountRoutes.delete(category, authenticate, limitedBody, async (context) => {
  const { name } = await input(context, saveCategory);
  await context.get('accounts').removeCategory(id(context.req.param('teamId')), id(context.req.param('categoryId')), true, name);
  return context.body(null, 204);
});

function page<T extends { id: string }>(rows: T[]) {
  const members = rows.slice(0, 50);
  return { members, next: rows.length > 50 ? members.at(-1)!.id : null };
}

accountRoutes.get(directory, authenticate, async (context) => {
  const parsed = directorySearch.safeParse(context.req.query());
  if (!parsed.success) throw new ApiError(422, 'INVALID_FILTER', 'Check the directory search and filters.');
  return context.json(page(await context.get('accounts').directory(id(context.req.param('teamId')), parsed.data)));
});
accountRoutes.get(roster, authenticate, async (context) => {
  const after = context.req.query('after');
  const rows = await context.get('accounts').roster(id(context.req.param('teamId')), id(context.req.param('categoryId')), after === undefined ? null : id(after));
  return context.json(page(rows));
});
accountRoutes.get(`${roster}/available-players`, authenticate, async (context) => {
  const parsed = rosterSearch.safeParse(context.req.query());
  if (!parsed.success) throw new ApiError(422, 'INVALID_FILTER', 'Check the player search.');
  const rows = await context.get('accounts').availablePlayers(id(context.req.param('teamId')), id(context.req.param('categoryId')), parsed.data);
  return context.json(page(rows));
});
accountRoutes.post(`${roster}/existing-player`, authenticate, limitedBody, async (context) => {
  const { memberId } = await input(context, assignPlayer);
  await context.get('accounts').assignPlayer(id(context.req.param('teamId')), id(context.req.param('categoryId')), id(memberId));
  return context.body(null, 204);
});
accountRoutes.post(`${directory}/bulk/preview`, authenticate, limitedBody, async (context) => {
  const { categoryIds, usernames } = await input(context, bulkPlayerNames);
  return context.json(await context.get('accounts').bulkNames(id(context.req.param('teamId')), categoryIds, usernames));
});
accountRoutes.post(`${directory}/bulk`, authenticate, limitedBody, async (context) => {
  const row = await input(context, bulkPlayer);
  const team = id(context.req.param('teamId'));
  const accounts = context.get('accounts');
  if (row.action === 'assign') return context.json({ id: await accounts.bulkAssign(team, row.categoryIds, row.username) });

  const receipt = (finish: boolean) => accounts.bulkCreate(team, row.categoryIds, row.attemptId, row.username, row.displayName, finish);
  const begun = await receipt(false);
  let created = false;
  // Recover from a lost Auth result through the service-only attempt marker.
  if (!begun.userId && !begun.memberId) {
    try {
      await accounts.createIdentity(internalAddress(row.username), row.password, row.attemptId);
      created = true;
    } catch (error) {
      if (!(error instanceof ApiError) || error.code !== 'USERNAME_TAKEN') throw error;
      const recovered = await receipt(false);
      if (!recovered.userId && !recovered.memberId) throw error;
    }
  }
  const finished = begun.memberId ? begun : await receipt(true);
  if (!finished.memberId) throw new ApiError(502, 'PLAYER_LINK_UNCONFIRMED', 'Roster assignment could not be confirmed. Retry the same row.');
  if (!created) {
    // A recovered receipt cannot prove that the password in this request was the one Auth accepted.
    // Verify it without resetting the account or sending credentials back to the browser.
    try { await passwordLogin(authConfig(context), row.username, row.password); created = true; }
    catch { /* The assignment succeeded. The UI can report that credentials were not confirmed. */ }
  }
  return context.json({ id: finished.memberId, credentialsConfirmed: created });
});

accountRoutes.patch(`${directory}/:memberId`, authenticate, limitedBody, async (context) => {
  const member = await input(context, updateMember);
  await context.get('accounts').updateMember(id(context.req.param('teamId')), id(context.req.param('memberId')), member);
  return context.body(null, 204);
});
accountRoutes.patch(`${directory}/:memberId/category-assignments`, authenticate, limitedBody, async (context) => {
  const { add, remove } = await input(context, changeMemberCategories);
  await context.get('accounts').changeMemberCategories(id(context.req.param('teamId')), id(context.req.param('memberId')), add, remove);
  return context.body(null, 204);
});
accountRoutes.patch(`${directory}/:memberId/username`, authenticate, limitedBody, async (context) => {
  const { username } = await input(context, changePlayerUsername);
  await context.get('accounts').changePlayerUsername(id(context.req.param('teamId')), id(context.req.param('memberId')), username);
  return context.body(null, 204);
});
accountRoutes.delete(`${directory}/:memberId`, authenticate, async (context) => {
  await context.get('accounts').removeTeamMember(id(context.req.param('teamId')), id(context.req.param('memberId')));
  return context.body(null, 204);
});
accountRoutes.post(roster, authenticate, limitedBody, async (context) => {
  const team = id(context.req.param('teamId'));
  const scope = id(context.req.param('categoryId'));
  const member = await input(context, createMember);
  const accounts = context.get('accounts');
  await accounts.checkProvisioning(team, scope, member.role, member.username);
  const user = await accounts.createIdentity(internalAddress(member.username), member.password);
  try {
    const memberId = await accounts.createRosterAccount(team, scope, user, member.displayName, member.role, member.username);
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
