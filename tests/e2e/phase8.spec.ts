import { expect, test } from '@playwright/test';
import type { Page, Route } from '@playwright/test';

const user = '15d1490e-f758-4e1e-bcf2-c2d4fa63bf9d';
const team = '8be46735-cf65-4baf-8610-a300114ecf48';
const otherTeam = '8be46735-cf65-4baf-8610-a300114ecf49';
const senior = { id: 'df370e04-e410-4999-86c0-e73c014bbbe2', name: 'Senior' };
const junior = { id: 'fb1370b3-b5df-4eb6-8fb9-6f57f2fc7526', name: 'Junior' };

async function signIn(page: Page, account: () => object, api: (route: Route) => Promise<void>, path: string) {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const token = `${header}.${Buffer.from(JSON.stringify({ sub: user, exp: Date.now() / 1000 + 1800 })).toString('base64url')}.fixture`;
  await page.route('https://project-fixture.supabase.co/**', (route) => {
    const headers = { 'Access-Control-Allow-Origin': 'http://127.0.0.1:4173', 'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': 'apikey, authorization, content-type, x-client-info, x-supabase-api-version' };
    return route.request().method() === 'OPTIONS' ? route.fulfill({ status: 204, headers }) : route.fulfill({ json: { id: user }, headers });
  });
  await page.route('**/api/v1/auth/password', (route) => route.fulfill({ json: { access_token: token, refresh_token: 'fixture-refresh' } }));
  await page.route('**/api/v1/me', (route) => route.fulfill({ json: { userId: user, username: 'fixture', ...account() } }));
  await page.route('**/api/v1/teams/**', api);
  await page.goto(path);
  await page.getByLabel('Username').fill('fixture');
  await page.getByLabel('Password', { exact: true }).fill('fixture-password');
  await page.getByRole('button', { name: 'Sign in' }).click();
}

test('resolves categories per team, blocks occupied deletion and lets admins create from empty', async ({ page }) => {
  let categories = [senior, junior];
  const queries: string[] = [];
  await signIn(page, () => ({ teams: [{ id: team, name: 'First team', role: 'admin', categories },
    { id: otherTeam, name: 'Second team', role: 'admin', categories: [] }] }), async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const category = path.split('/')[6];
    if (path.endsWith('/dependencies')) return route.fulfill({ json: { players: 2, coaches: 1, matches: category === junior.id ? 1 : 0, pendingUploads: 0, pendingCleanup: 0 } });
    if (request.method() === 'DELETE') {
      expect(request.postDataJSON()).toEqual({ name: 'Senior' });
      categories = categories.filter((item) => item.id !== category);
      return route.fulfill({ status: 204 });
    }
    if (path.endsWith('/matches')) { queries.push(category!); return route.fulfill({ json: { items: [], next: null } }); }
    return route.fulfill({ json: { used: 0, reserved: 0, cleanup: 0, limit: 250000000 } });
  }, '/');
  await expect(page.getByRole('heading', { name: 'Choose a category' })).toBeVisible();
  expect(queries).toEqual([]);
  await page.getByRole('button', { name: 'Senior', exact: true }).click();
  await expect(page.getByText('No matches in this category.')).toBeVisible();
  expect(queries.every((category) => category === senior.id)).toBe(true);
  await page.getByLabel('Active team').selectOption(otherTeam);
  await expect(page.getByRole('heading', { name: 'No categories yet' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Create category' })).toBeVisible();
  await page.getByLabel('Active team').selectOption(team);
  await expect(page.getByLabel('Active category')).toHaveValue(senior.id);
  await page.reload();
  await expect(page.getByLabel('Active category')).toHaveValue(senior.id);
  await page.getByRole('link', { name: 'Categories', exact: true }).click();
  await page.getByRole('button', { name: 'Delete Junior' }).click();
  await expect(page.getByText(/Remove every match/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Confirm deletion' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Delete Senior' }).click();
  await expect(page.getByText('2 assigned players · 1 assigned coaches · 0 matches')).toBeVisible();
  await page.getByRole('button', { name: 'Confirm deletion' }).click();
  await expect(page.getByText('Deleted Senior.')).toBeVisible();
  await page.getByRole('link', { name: 'Matches' }).click();
  await expect(page.getByText('Admin · Junior')).toBeVisible();
  await expect(page.getByText('No matches in this category.')).toBeVisible();
  expect(queries.at(-1)).toBe(junior.id);
});

test('previews bulk creation and assignment, retries the same row and exports new credentials once', async ({ page }) => {
  const requests: { username: string; action: string; attemptId?: string; password?: string; categoryIds: string[] }[] = [];
  await signIn(page, () => ({ teams: [{ id: team, name: 'First team', role: 'admin', categories: [senior, junior] }] }), async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path.endsWith('/bulk/preview')) return route.fulfill({ json: { 'new-player': 'available', 'retry-player': 'available', 'existing-player': 'existing' } });
    if (path.endsWith('/bulk')) {
      const row = request.postDataJSON() as typeof requests[number];
      const seen = requests.filter((previous) => previous.username === row.username);
      requests.push(row);
      if (row.username === 'retry-player' && !seen.length) return route.fulfill({ status: 502, json: { error: { message: 'Try again.' } } });
      return route.fulfill({ json: { id: user, ...(row.action === 'create' && { credentialsConfirmed: true }) } });
    }
    return route.fulfill({ json: { members: [], next: null } });
  }, '/app/directory');

  await page.getByRole('button', { name: 'Bulk add players' }).click();
  await page.getByLabel('Player names, one per line').fill('New Player\nRetry Player\nExisting Player\nExtra');
  await page.getByRole('button', { name: 'Preview names' }).click();
  await page.getByRole('button', { name: 'Remove player 4' }).click();
  const rows = page.getByRole('region', { name: 'Bulk add players' }).getByRole('listitem');
  await rows.nth(2).getByLabel('Action').selectOption('assign');
  await page.getByLabel('Senior', { exact: true }).check();
  await page.getByLabel('Junior', { exact: true }).check();
  await rows.nth(0).getByLabel('Use shared password').check();
  await page.getByLabel('Shared initial password').fill('sixsix');
  await page.getByRole('button', { name: 'Apply to selected rows' }).click();
  expect(requests).toEqual([]);
  await page.getByRole('button', { name: 'Check usernames' }).click();
  await page.getByRole('button', { name: 'Confirm ready rows' }).click();
  await expect(page.getByText('Assigned existing player', { exact: true })).toBeVisible();
  await expect(page.getByText(/This row can be retried/)).toBeVisible();
  await page.getByRole('button', { name: 'Continue or retry failed rows' }).click();
  await expect(page.getByText('Created player', { exact: true })).toHaveCount(2);
  const retry = requests.filter(({ username }) => username === 'retry-player');
  expect(retry).toHaveLength(2);
  expect(retry[1]).toEqual(retry[0]);
  expect(requests.find(({ username }) => username === 'new-player')).toMatchObject({ action: 'create', password: 'sixsix', categoryIds: [senior.id, junior.id] });
  expect(requests.find(({ username }) => username === 'existing-player')).not.toHaveProperty('password');
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download new player credentials' }).click();
  const file = await download;
  const content = await file.createReadStream();
  let csv = '';
  for await (const buffer of content) csv += buffer.toString();
  expect(csv).toContain('new-player,sixsix');
  expect(csv).toContain('retry-player,');
  expect(csv).not.toContain('existing-player');
  await expect(page.getByRole('button', { name: 'Download new player credentials' })).toHaveCount(0);
});
