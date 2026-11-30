import { expect, test } from '@playwright/test';

test('redirects the public root to team sign-in without requesting diagnostics', async ({ page }) => {
  const redirect = await page.request.get('/', { maxRedirects: 0 });
  expect(redirect.status()).toBe(302);
  expect(redirect.headers().location).toBe('/app');
  let healthRequests = 0;
  page.on('request', (request) => { if (request.url().endsWith('/api/v1/health')) healthRequests++; });
  await page.goto('/');
  await expect(page).toHaveURL('/app');
  await expect(page.getByRole('heading', { name: 'Team sign-in' })).toBeVisible();
  await expect(page.getByText('API operational')).toHaveCount(0);
  expect(healthRequests).toBe(0);

  const manifestResponse = await page.request.get('/manifest.webmanifest');
  expect(manifestResponse.ok()).toBe(true);
  const manifest = await manifestResponse.json();
  expect(manifest.start_url).toBe('/app');
  expect(manifest.display).toBe('standalone');
  for (const icon of manifest.icons) {
    const image = await page.request.get(icon.src);
    expect(image.headers()['content-type']).toContain('image/png');
  }
});

test('keeps API errors in JSON and shows a minimal page for an unknown route', async ({ page }) => {
  const response = await page.goto('/api/v1/unknown');
  expect(response?.status()).toBe(404);
  expect(response?.headers()['content-type']).toContain('application/json');

  await page.goto('/app/no-such-page');
  await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible();
  await page.getByRole('link', { name: 'Open team app' }).click();
  await expect(page.getByRole('heading', { name: 'Team sign-in' })).toBeVisible();
});
