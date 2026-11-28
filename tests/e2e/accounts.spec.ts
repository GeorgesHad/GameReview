import { expect, test } from '@playwright/test';

const uid = '15d1490e-f758-4e1e-bcf2-c2d4fa63bf9d';
const adminTeam = '8be46735-cf65-4baf-8610-a300114ecf48';
const playerTeam = 'a58701af-1f73-44fc-ace0-6d039a5860c3';
const general = 'df370e04-e410-4999-86c0-e73c014bbbe2';
const senior = 'f32ccddc-fb82-4ef4-9c00-24c60d3f066b';
const user = { id: uid, email: 'member@example.test', aud: 'authenticated' };
const account = { userId: uid, displayName: 'Test member', teams: [
  { id: adminTeam, name: 'Green FC', role: 'elevated_coach', categories: [{ id: general, name: 'General' }, { id: senior, name: 'Senior' }] }, { id: playerTeam, name: 'Blue FC', role: 'player', categories: [{ id: general, name: 'General' }] },
] };
const authOrigin = 'https://project-fixture.supabase.co';
const cors = { 'Access-Control-Allow-Origin': 'http://127.0.0.1:4173', 'Access-Control-Allow-Methods': 'POST, PUT, OPTIONS',
  'Access-Control-Allow-Headers': 'apikey, authorization, content-type, x-client-info, x-supabase-api-version' };
const password = 'fixture-password';
const accessToken = `${Buffer.from('{"alg":"HS256","typ":"JWT"}').toString('base64url')}.${Buffer.from(JSON.stringify({ sub: uid, exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url')}.example`;

test('protects routes, persists team and session across reload, and signs out', async ({ page }) => {
  let expired = false;
  let rosterCalls = 0;
  let signedOut = 0;
  let passwordChanged = false;
  await page.route(`${authOrigin}/**`, async (route) => {
    const req = route.request();
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    if (req.url().includes('/auth/v1/token?')) {
      if (req.postDataJSON()?.password !== password) return route.fulfill({ status: 400, headers: cors, json: { error_code: 'invalid_credentials', msg: 'Invalid login' } });
      return route.fulfill({ headers: cors, json: { access_token: accessToken, refresh_token: 'fixture-refresh', expires_in: 3600, token_type: 'bearer', user } });
    }
    if (req.url().includes('/auth/v1/logout')) { signedOut++; return route.fulfill({ status: 204, headers: cors }); }
    if (req.url().endsWith('/auth/v1/user') && req.method() === 'PUT') {
      expect(req.postDataJSON()).toMatchObject({ current_password: password, password: 'new-fixture-password' });
      passwordChanged = true;
      return route.fulfill({ headers: cors, json: user });
    }
    return route.fulfill({ status: 404, headers: cors });
  });
  await page.route('**/api/v1/me', async (route) => {
    expect(route.request().headers().authorization).toBe(`Bearer ${accessToken}`);
    return expired ? route.fulfill({ status: 401, json: { error: { code: 'SIGN_IN_REQUIRED' } } }) : route.fulfill({ json: account });
  });
  await page.route(`**/api/v1/teams/${adminTeam}/categories/*/members`, async (route) => {
    rosterCalls++;
    return route.fulfill({ json: { members: [], next: null } });
  });

  async function signIn(input: string) {
    await page.getByLabel('Email').fill(user.email);
    await page.getByLabel('Password', { exact: true }).fill(input);
    await page.getByRole('button', { name: 'Sign in' }).click();
  }

  await page.goto('/app/members');
  await expect(page.getByRole('heading', { name: 'Team sign-in' })).toBeVisible();
  expect(rosterCalls).toBe(0);
  await signIn('wrong-password');
  await expect(page.getByRole('alert')).toContainText('Sign-in failed');
  await signIn(password);
  await expect(page.getByRole('heading', { name: 'Category roster' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Create account' })).toBeEnabled();
  await page.getByLabel('Active category').selectOption(senior);
  await expect(page.getByRole('button', { name: 'Create account' })).toBeEnabled();
  await page.reload();
  await expect(page.getByLabel('Active category')).toHaveValue(senior);
  await page.getByLabel('Active team').selectOption(playerTeam);
  await expect(page.getByRole('alert')).toContainText('do not have access');
  await expect(page.getByRole('link', { name: 'Category roster' })).toHaveCount(0);
  await page.reload();
  await expect(page.getByLabel('Active team')).toHaveValue(playerTeam);
  await page.getByRole('link', { name: 'Account', exact: true }).click();
  await page.getByLabel('Current password').fill(password);
  await page.getByLabel('New password', { exact: true }).fill('new-fixture-password');
  await page.getByLabel('Confirm new password').fill('new-fixture-password');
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
