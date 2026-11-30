import { expect, test } from '@playwright/test';

const user = '15d1490e-f758-4e1e-bcf2-c2d4fa63bf9d';
const team = '8be46735-cf65-4baf-8610-a300114ecf48';
const category = 'df370e04-e410-4999-86c0-e73c014bbbe2';
const other = 'fb1370b3-b5df-4eb6-8fb9-6f57f2fc7526';
const match = 'f32ccddc-fb82-4ef4-9c00-24c60d3f066b';
const href = `/app/matches/${match}`;
const scoped = `${href}?team=${team}&category=${category}`;
const api = `/api/v1/teams/${team}/categories`;
const selectedCategory = `football-review-category:${user}:${team}`;
const auth = 'https://project-fixture.supabase.co';

for (const role of ['admin', 'coach', 'player'] as const) {
  test(`${role} restores the match scope without guessing and preserves fresh link errors`, async ({ page }) => {
    const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
    const token = `${header}.${Buffer.from(JSON.stringify({ sub: user, exp: Date.now() / 1000 + 1800 })).toString('base64url')}.fixture`;
    const details = { id: match, opponent: 'Green Rovers', date: '2026-11-29', status: 'published', deleting: false,
      competition: 'Cup', result: '2–1', venue: 'home', recordings: [] };
    const account = { userId: user, displayName: 'Member', username: 'member', videoLabTeamId: null, teams: [
      { id: team, name: 'Green FC', role, categories: [{ id: other, name: 'Juniors' }, { id: category, name: 'Seniors' }] },
    ] };
    const requestScopes: string[] = [];
    let detailsStatus = 200;
    let releaseAccount = () => {};
    let releaseScope = () => {};
    const accountGate = new Promise<void>((resolve) => { releaseAccount = resolve; });
    const scopeGate = new Promise<void>((resolve) => { releaseScope = resolve; });

    await page.addInitScript(([key, value]) => {
      if (!localStorage.getItem(key!)) localStorage.setItem(key!, value!);
    }, [selectedCategory, other]);
    await page.route(`${auth}/**`, (route) => {
      const headers = { 'Access-Control-Allow-Origin': 'http://127.0.0.1:4173', 'Access-Control-Allow-Methods': 'GET, OPTIONS',
        'Access-Control-Allow-Headers': 'apikey, authorization, content-type, x-client-info, x-supabase-api-version' };
      return route.request().method() === 'OPTIONS' ? route.fulfill({ status: 204, headers }) : route.fulfill({ json: { id: user }, headers });
    });
    await page.route('**/api/v1/auth/password', (route) => route.fulfill({ json: { access_token: token, refresh_token: 'fixture-refresh' } }));
    await page.route('**/api/v1/me', async (route) => { await accountGate; await route.fulfill({ json: account }); });
    await page.route(`**/api/v1/matches/${match}/scope`, async (route) => {
      await scopeGate;
      await route.fulfill({ json: { teamId: team, categoryId: category } });
    });
    await page.route(`**${api}/**`, async (route) => {
      const path = new URL(route.request().url()).pathname;
      const matchCategory = path.split('/')[6]!;
      if (path.endsWith(`/matches/${match}`)) {
        requestScopes.push(matchCategory);
        if (matchCategory !== category || detailsStatus === 404) return route.fulfill({
          status: 404, json: { error: { code: 'MATCH_NOT_FOUND', message: 'This match was not found in the selected category.' } },
        });
        if (detailsStatus === 403) return route.fulfill({
          status: 403, json: { error: { code: 'MATCH_SCOPE_REQUIRED', message: 'Your current role does not allow access.' } },
        });
        return route.fulfill({ json: details });
      }
      if (path.endsWith('/players')) return route.fulfill({ json: [] });
      if (path.endsWith('/storage')) return route.fulfill({ json: { used: 0, reserved: 0, limit: 250_000_000 } });
      return route.fulfill({ json: { items: [], next: null } });
    });

    await page.goto(href);
    await page.getByLabel('Username').fill('member');
    await page.getByLabel('Password').fill('fixture-password');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByText('Loading your teams…')).toBeVisible();
    expect(requestScopes).toEqual([]);
    releaseAccount();
    await expect(page.getByText('Finding match…')).toBeVisible();
    expect(requestScopes).toEqual([]);
    releaseScope();
    await expect(page.getByRole('heading', { name: 'Green Rovers' })).toBeVisible();
    await expect(page).toHaveURL(scoped);
    await expect(page.getByLabel('Active category')).toHaveValue(category);
    expect(requestScopes).toContain(category);
    expect(new Set(requestScopes)).toEqual(new Set([category]));

    // Switching scope leaves the detail route before it can issue a request in the new category.
    await page.getByLabel('Active category').selectOption(other);
    await expect(page).toHaveURL('/app');
    expect(new Set(requestScopes)).toEqual(new Set([category]));
    await page.goBack();
    await expect(page.getByRole('heading', { name: 'Green Rovers' })).toBeVisible();
    await expect(page.getByLabel('Active category')).toHaveValue(category);

    detailsStatus = 403;
    await page.reload();
    await expect(page.getByRole('alert')).toHaveText('Your current role does not allow access.');
    await expect(page).toHaveURL(scoped);

    detailsStatus = 404;
    await page.reload();
    await expect(page).toHaveURL('/app?notice=match-unavailable');
    await expect(page.getByText('The previously open match is no longer available.')).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);

    await page.goto(scoped);
    await expect(page.getByRole('alert')).toHaveText('This match was not found in the selected category.');
    await expect(page).toHaveURL(scoped);
    detailsStatus = 200;
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Green Rovers' })).toBeVisible();
    const validRequestCount = requestScopes.length;
    account.teams[0]!.categories = [{ id: other, name: 'Juniors' }];
    await page.reload();
    await expect(page).toHaveURL('/app?notice=match-unavailable');
    expect(requestScopes).toHaveLength(validRequestCount);
    expect(new Set(requestScopes)).toEqual(new Set([category]));
  });
}
