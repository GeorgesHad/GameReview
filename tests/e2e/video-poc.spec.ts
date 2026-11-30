import { expect, test } from '@playwright/test';

test('the retired DEV video lab bookmark offers a link back to the team app', async ({ page }) => {
  await page.goto('/video-poc');
  await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible();
  await page.getByRole('link', { name: 'Open team app' }).click();
  await expect(page.getByRole('heading', { name: 'Team sign-in' })).toBeVisible();
});
