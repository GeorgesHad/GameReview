import { expect, test } from '@playwright/test';

const uid = '15d1490e-f758-4e1e-bcf2-c2d4fa63bf9d';
const adminTeam = '8be46735-cf65-4baf-8610-a300114ecf48';
const coachTeam = '72d1cb35-6df1-4ede-8746-829b9d0b8f5b';
const candidateId = '82d1cb35-6df1-4ede-8746-829b9d0b8f5b';
const coachMemberId = '82d1cb35-6df1-4ede-8746-829b9d0b8f5c';
const peerAdminId = '82d1cb35-6df1-4ede-8746-829b9d0b8f5d';
const playerTeam = 'a58701af-1f73-44fc-ace0-6d039a5860c3';
const general = 'df370e04-e410-4999-86c0-e73c014bbbe2';
const senior = 'f32ccddc-fb82-4ef4-9c00-24c60d3f066b';
const user = { id: uid, email: 'member@example.test', aud: 'authenticated' };
const account = { userId: uid, displayName: 'Test member', username: 'member', teams: [
  { id: adminTeam, name: 'Green FC', role: 'admin', categories: [{ id: general, name: 'General' }, { id: senior, name: 'Senior' }] }, { id: playerTeam, name: 'Blue FC', role: 'player', categories: [{ id: general, name: 'General' }] },
  { id: coachTeam, name: 'Orange FC', role: 'coach', categories: [{ id: senior, name: 'Senior' }] },
] };
const authOrigin = 'https://project-fixture.supabase.co';
const cors = { 'Access-Control-Allow-Origin': 'http://127.0.0.1:4173', 'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS',
  'Access-Control-Allow-Headers': 'apikey, authorization, content-type, x-client-info, x-supabase-api-version' };
const password = 'fixture-password';
const accessToken = `${Buffer.from('{"alg":"HS256","typ":"JWT"}').toString('base64url')}.${Buffer.from(JSON.stringify({ sub: uid, exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url')}.example`;

test('protects routes, persists team and session across reload, and signs out', async ({ page }) => {
  let expired = false;
  let signedOut = 0;
  let passwordChanged = false;
  await page.route(`${authOrigin}/**`, async (route) => {
    const req = route.request();
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    if (req.url().endsWith('/auth/v1/user') && req.method() === 'GET') return route.fulfill({ headers: cors, json: user });
    if (req.url().includes('/auth/v1/logout')) { signedOut++; return route.fulfill({ status: 204, headers: cors }); }
    if (req.url().endsWith('/auth/v1/user') && req.method() === 'PUT') {
      expect(req.postDataJSON()).toMatchObject({ current_password: password, password: 'simple' });
      passwordChanged = true;
      return route.fulfill({ headers: cors, json: user });
    }
    return route.fulfill({ status: 404, headers: cors });
  });
  await page.route('**/api/v1/auth/password', async (route) => {
    expect(route.request().postDataJSON()?.username).toBe('member');
    if (route.request().postDataJSON()?.password !== password) return route.fulfill({ status: 401, json: { error: { message: 'Sign-in failed.' } } });
    return route.fulfill({ json: { access_token: accessToken, refresh_token: 'fixture-refresh' } });
  });
  await page.route('**/api/v1/me', async (route) => {
    expect(route.request().headers().authorization).toBe(`Bearer ${accessToken}`);
    return expired ? route.fulfill({ status: 401, json: { error: { code: 'SIGN_IN_REQUIRED' } } }) : route.fulfill({ json: account });
  });
  await page.route(`**/api/v1/teams/*/categories/*/matches`, (route) => route.fulfill({ json: { items: [], next: null } }));
  await page.route(`**/api/v1/teams/*/categories/*/matches/storage`, (route) =>
    route.fulfill({ json: { used: 0, reserved: 0, cleanup: 0, limit: 250_000_000 } }));

  let assigned = false;
  let submittedAssignments = false;
  let playerUsername = 'sam';
  const deleted: string[] = [];
  await page.route(`**/api/v1/teams/${adminTeam}/members/*`, async (route) => {
    expect(route.request().method()).toBe('DELETE');
    const id = new URL(route.request().url()).pathname.split('/').at(-1)!;
    expect([candidateId, coachMemberId]).toContain(id);
    deleted.push(id);
    return route.fulfill({ status: 204 });
  });
  await page.route(`**/api/v1/teams/${adminTeam}/members*`, async (route) => {
    const url = new URL(route.request().url());
    if (!deleted.includes(candidateId) && url.searchParams.get('q') === 'sam' && url.searchParams.get('role') === 'player' &&
        url.searchParams.get('status') === 'active' && url.searchParams.get('category') === general) {
      return route.fulfill({ json: { members: [{ id: candidateId, userId: candidateId, username: playerUsername, displayName: 'Sam Player',
        role: 'player', active: true, categoryIds: submittedAssignments ? [general, senior] : [general], canResetPassword: true }], next: null } });
    }
    const staff = [
      { id: coachMemberId, userId: coachMemberId, displayName: 'Casey Coach', role: 'coach' },
      { id: peerAdminId, userId: peerAdminId, displayName: 'Alex Admin', role: 'admin' },
    ].filter((item) => url.searchParams.get('role') === item.role && !deleted.includes(item.id));
    if (staff.length) return route.fulfill({
      json: { members: staff.map((item) => ({ ...item, active: true, categoryIds: [general], canResetPassword: false })), next: null },
    });
    return route.fulfill({ json: { members: [], next: null } });
  });
  await page.route(`**/api/v1/teams/${adminTeam}/members/${candidateId}/category-assignments`, (route) => {
    expect(route.request().postDataJSON()).toEqual({ add: [senior], remove: [] });
    submittedAssignments = true;
    return route.fulfill({ status: 204 });
  });
  await page.route(`**/api/v1/teams/${adminTeam}/members/${candidateId}/username`, (route) => {
    expect(route.request().method()).toBe('PATCH');
    expect(route.request().postDataJSON()).toEqual({ username: 'sam-renamed' });
    playerUsername = 'sam-renamed';
    return route.fulfill({ status: 204 });
  });
  await page.route(`**/api/v1/teams/${coachTeam}/members*`, (route) => route.fulfill({ json: { members: [], next: null } }));
  await page.route(`**/api/v1/teams/${coachTeam}/categories/${senior}/members**`, async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname.endsWith('/available-players')) return route.fulfill({ json: { members: [{ id: candidateId, username: 'sam', displayName: 'Sam Player' }], next: null } });
    if (pathname.endsWith('/existing-player')) {
      expect(route.request().postDataJSON()).toEqual({ memberId: candidateId });
      assigned = true;
      return route.fulfill({ status: 204 });
    }
    return route.fulfill({ json: { members: [], next: null } });
  });

  async function signIn(input: string) {
    await page.getByLabel('Username').fill('MEMBER');
    await page.getByLabel('Password', { exact: true }).fill(input);
    await page.getByRole('button', { name: 'Sign in' }).click();
  }

  await page.goto('/app/directory');
  await expect(page.getByRole('heading', { name: 'Team sign-in' })).toBeVisible();
  await signIn('wrong-password');
  await expect(page.getByRole('alert')).toContainText('Sign-in failed');
  await signIn(password);
  await expect(page).toHaveURL(/\/app\/members$/);
  await expect(page.getByRole('heading', { name: 'Members' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'DEV video lab' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Create account' })).toBeEnabled();
  await expect(page.getByLabel('Active category')).toHaveCount(0);
  const memberFilters = page.locator('summary').filter({ hasText: 'Search & filters' });
  await expect(page.getByLabel('Search members')).toBeHidden();
  await memberFilters.click();
  await expect(page.getByRole('combobox', { name: 'Category', exact: true })).toHaveValue('');
  await expect(page.getByRole('option', { name: 'Unassigned' })).toBeAttached();
  await page.reload();
  await memberFilters.click();
  await page.getByLabel('Search members').fill('sam');
  await page.getByRole('combobox', { name: 'Role', exact: true }).selectOption('player');
  await page.getByRole('combobox', { name: 'Category', exact: true }).selectOption(general);
  await page.getByRole('combobox', { name: 'Status', exact: true }).selectOption('active');
  await page.getByRole('button', { name: 'Apply filters' }).click();
  await expect(page.getByRole('heading', { name: 'Sam Player' })).toBeVisible();
  await memberFilters.click();
  await expect(memberFilters).toContainText('4 active');
  await expect(page.getByLabel('Search members')).toBeHidden();
  await expect(page.getByRole('heading', { name: 'Sam Player' })).toBeVisible();
  await memberFilters.click();
  await expect(page.getByLabel('Search members')).toHaveValue('sam');
  await page.locator('summary[aria-label="Manage Sam Player"]').click();
  await page.getByRole('button', { name: 'Manage categories' }).click();
  await page.getByRole('checkbox', { name: 'Senior' }).check();
  await page.getByRole('button', { name: 'Save category assignments' }).click();
  await expect(page.getByText(/@sam.*General, Senior/)).toBeVisible();
  expect(submittedAssignments).toBe(true);
  await page.getByRole('button', { name: 'Change username' }).click();
  await expect(page.getByLabel('New username')).toHaveValue('sam');
  await page.getByLabel('New username').fill('not valid');
  await page.getByRole('button', { name: 'Save username' }).click();
  await expect(page.getByRole('alert')).toContainText('Use 3–48 letters');
  await page.getByLabel('New username').fill('SAM-Renamed');
  await page.getByRole('button', { name: 'Save username' }).click();
  await expect(page.getByRole('status')).toContainText('Username updated.');
  await expect(page.getByText(/@sam-renamed.*General, Senior/)).toBeVisible();
  const deletePlayer = page.getByRole('button', { name: 'Delete player Sam Player' });
  await deletePlayer.click();
  await expect(page.getByText(/Remove this player from Green FC and all its categories/)).toBeVisible();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  expect(deleted).toEqual([]);
  await deletePlayer.click();
  await page.getByRole('button', { name: 'Confirm removal from team' }).click();
  await expect(page.getByText('Sam Player was removed from Green FC.')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Sam Player' })).toHaveCount(0);
  expect(deleted).toEqual([candidateId]);
  await page.getByLabel('Search members').fill('');
  await page.getByRole('combobox', { name: 'Role', exact: true }).selectOption('coach');
  await page.getByRole('button', { name: 'Apply filters' }).click();
  await page.locator('summary[aria-label="Manage Casey Coach"]').click();
  await expect(page.getByRole('button', { name: 'Change username' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Delete coach Casey Coach' }).click();
  await expect(page.getByText(/Remove this coach from Green FC and all its categories/)).toBeVisible();
  await page.getByRole('button', { name: 'Confirm removal from team' }).click();
  await expect(page.getByText('Casey Coach was removed from Green FC.')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Casey Coach' })).toHaveCount(0);
  expect(deleted).toEqual([candidateId, coachMemberId]);
  await page.getByRole('combobox', { name: 'Role', exact: true }).selectOption('admin');
  await page.getByRole('button', { name: 'Apply filters' }).click();
  await expect(page.getByRole('heading', { name: 'Alex Admin' })).toBeVisible();
  await expect(page.getByRole('button', { name: /^Delete/ })).toHaveCount(0);
  await page.getByLabel('Active team').selectOption(coachTeam);
  await expect(page.getByRole('link', { name: 'Team directory' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Categories', exact: true })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Members' })).toBeVisible();
  await memberFilters.click();
  await expect(page.getByRole('option', { name: 'Unassigned' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Add existing player' }).click();
  await page.getByRole('button', { name: 'Add Sam Player' }).click();
  await expect(page.getByRole('status')).toHaveText('Player added to the category.');
  expect(assigned).toBe(true);
  await expect(page.getByRole('button', { name: 'Link approved account' })).toHaveCount(0);
  await page.getByLabel('Active team').selectOption(playerTeam);
  await expect(page.getByRole('heading', { name: 'Match review' })).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Members' })).toHaveCount(0);
  await page.reload();
  await expect(page.getByLabel('Active team')).toHaveValue(playerTeam);
  await page.getByRole('link', { name: 'Account', exact: true }).click();
  await page.getByLabel('Current password').fill(password);
  await page.getByLabel('New password', { exact: true }).fill('simple');
  await page.getByLabel('Confirm new password').fill('simple');
  await page.getByRole('button', { name: 'Save password' }).click();
  await expect(page.getByRole('status')).toHaveText('Password changed.');
  expect(passwordChanged).toBe(true);

  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByRole('heading', { name: 'Team sign-in' })).toBeVisible();
  expect(signedOut).toBe(1);
  await signIn(password);
  await expect(page.getByRole('heading', { name: 'Change password' })).toBeVisible();
  expired = true;
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Team sign-in' })).toBeVisible();
  expect(signedOut).toBe(2);
});
