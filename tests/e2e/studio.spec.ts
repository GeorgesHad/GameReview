import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { parseNotesCsv } from '../../backend/src/matches/csv';
import type { ImportRow, MatchDetail } from '../../shared/contracts/matches';
import type { StudioSession } from '../../frontend/src/studio/model';

const uuid = (n: number) => `c8a65432-1000-4000-8000-${String(n).padStart(12, '0')}`;
const [team, category, unauthorized, member, otherMember, alice, bea, celine, matchId, uploaded, archived] =
  Array.from({ length: 11 }, (_, index) => uuid(index + 1)) as [string, string, string, string, string, string, string, string, string, string, string];
const path = `/api/v1/teams/${team}/categories/${category}`;
const auth = 'https://project-fixture.supabase.co';
const fixture = await readFile('tests/fixtures/video-poc.mp4');
const fixtureTwo = await readFile('tests/fixtures/note-clip-avc-aac.mp4');
const roster = [
  { id: bea, displayName: 'Bea Forward', username: 'bea' },
  { id: celine, displayName: 'Céline Keeper', username: 'c1' },
  { id: alice, displayName: 'Alice Defender', username: 'alice' },
].map((p) => ({ ...p, userId: p.id, role: 'player', active: true, categoryIds: [category], canResetPassword: false }));

async function authFixtures(page: Page, initial: 'admin' | 'coach' | 'player' = 'coach') {
  const actor = { role: initial, id: member, denied: false };
  const user = () => ({ id: actor.id, email: 'fixture@example.test', aud: 'authenticated' });
  const token = () => `${Buffer.from('{"alg":"HS256","typ":"JWT"}').toString('base64url')}.${Buffer.from(JSON.stringify({ sub: actor.id, exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url')}.fixture`;
  const cors = { 'Access-Control-Allow-Origin': 'http://127.0.0.1:4173', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'apikey, authorization, content-type, x-client-info, x-supabase-api-version' };
  await page.route(`${auth}/**`, (route) => {
    if (route.request().method() === 'OPTIONS' || route.request().url().includes('/logout')) return route.fulfill({ headers: cors, status: 204 });
    return route.fulfill({ headers: cors, json: user() });
  });
  await page.route('**/api/v1/auth/password', (route) => route.fulfill({ json: { access_token: token(), refresh_token: 'fixture-studio' } }));
  await page.route('**/api/v1/me', (route) => route.fulfill({ json: {
    userId: actor.id, displayName: 'Test Coach', username: 'coach',
    teams: [{ id: team, name: 'Green FC', role: actor.role, categories: [{ id: category, name: 'Senior' }] }],
  } }));
  const rosterPaths: string[] = [];
  await page.route('**/api/v1/teams/*/categories/*/members*', (route) => {
    const url = new URL(route.request().url());
    rosterPaths.push(url.pathname);
    if (actor.denied || actor.role === 'player' || url.pathname !== `${path}/members`) {
      return route.fulfill({ status: 403, json: { error: { message: 'Roster access is denied.' } } });
    }
    // Exercise roster pagination and selectors independent of match creation.
    return route.fulfill({ json: url.searchParams.has('after') ? { members: roster.slice(1), next: null }
      : { members: roster.slice(0, 1), next: bea } });
  });
  return { actor, rosterPaths };
}

async function signIn(page: Page) {
  await page.getByLabel('Username').fill('coach');
  await page.getByLabel('Password', { exact: true }).fill('fixture-pass');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
}

async function createSession(page: Page, name: string) {
  await page.getByLabel('New session name').fill(name);
  await page.getByRole('button', { name: 'Create session', exact: true }).click();
  await expect(page.getByRole('heading', { name, exact: true })).toBeVisible();
}

const media = (name: string, buffer = fixture) => ({ name, mimeType: 'video/mp4', buffer });
async function position(page: Page, at: number) {
  const video = page.getByLabel('Match video', { exact: true });
  await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.readyState)).toBeGreaterThan(0);
  await video.evaluate((element: HTMLVideoElement, time) => {
    element.currentTime = time;
    if (!element.seeking) return;
    return new Promise<void>((resolve) => { element.addEventListener('seeked', () => resolve(), { once: true }); });
  }, at);
  await expect(page.getByLabel('Local video position')).toBeEnabled();
  await page.getByLabel('Analysis workspace', { exact: true }).focus();
  return video;
}

test('authorizes staff and isolates saved sessions by account and category', async ({ page }) => {
  const { actor, rosterPaths } = await authFixtures(page, 'admin');
  await page.goto('/app/studio');
  await signIn(page);
  await expect(page.getByRole('link', { name: 'Analysis Studio' })).toBeVisible();
  await createSession(page, 'Private admin session');
  expect(rosterPaths).toEqual([`${path}/members`, `${path}/members`]);
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByRole('heading', { name: 'Team sign-in' })).toBeVisible();
  actor.id = otherMember; actor.role = 'coach';
  await signIn(page);
  await expect(page.getByRole('heading', { name: 'Analysis Studio' })).toBeVisible();
  await expect(page.getByRole('option', { name: 'Private admin session' })).toHaveCount(0);
  await createSession(page, 'Coach session');
  await page.goto(`/app/studio?team=${team}&category=${unauthorized}`);
  await expect(page.getByRole('alert')).toContainText('requires staff access');
  await expect(page.getByLabel('New session name')).toHaveCount(0);
  expect(rosterPaths.every((item) => item === `${path}/members`)).toBe(true);
  actor.denied = true;
  await page.goto('/app/studio');
  await expect(page.getByRole('alert')).toContainText('Roster access is denied');
  await expect(page.getByLabel('Saved session')).toHaveCount(0);
  actor.denied = false; actor.role = 'player';
  await page.reload();
  await expect(page.getByRole('alert')).toContainText('requires staff access');
  await expect(page.getByRole('link', { name: 'Analysis Studio' })).toHaveCount(0);
  await expect(page.getByLabel('Saved session')).toHaveCount(0);
});

test('captures notes by keyboard, restores playback and recovers files, bookmarks and recipient history', async ({ page }) => {
  const calls: string[] = [];
  await authFixtures(page);
  page.on('request', (request) => { if (request.url().includes('/api/v1/') || request.url().includes('r2.cloudflarestorage')) calls.push(request.url()); });
  await page.goto('/app/studio');
  await signIn(page);
  await createSession(page, 'Coach tape');
  const add = page.getByLabel('Select local video files');
  await add.setInputFiles([media('First camera.mp4'), media('Second camera.mp4', fixtureTwo)]);
  await expect(page.getByRole('combobox', { name: 'Local recording', exact: true }).locator('option')).toHaveCount(2);
  const video = await position(page, 3.2);
  const callsBeforePlayback = calls.length;
  await page.context().setOffline(true);
  for (const key of ['1', '2', '3', '4', 'n']) {
    await page.keyboard.press(key);
    await expect(page.getByRole('heading', { name: 'Choose recipients' })).toBeVisible();
    await page.getByLabel('Search players').fill('alice');
    await page.keyboard.press('Enter');
    await expect(page.getByLabel('Start', { exact: true })).toHaveValue('00:00:00');
    await expect(page.getByLabel('End', { exact: true })).toHaveValue('00:00:03.200');
    if (key === '1') {
      await page.keyboard.type('Cover the wing');
      await expect(page.getByLabel('Feedback')).toHaveValue('Cover the wing');
      await page.getByRole('button', { name: 'Preview segment', exact: true }).click();
      await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.currentTime)).toBeLessThan(2);
      await page.getByLabel('Feedback').focus();
      await page.keyboard.press('Control+Enter');
      await expect(page.getByText('Cover the wing', { exact: true })).toBeVisible();
      await expect.poll(() => video.evaluate((element: HTMLVideoElement) => !element.paused && element.currentTime >= 3.15)).toBe(true);
      await page.getByRole('button', { name: 'Pause', exact: true }).click();
      await position(page, 3.2);
    } else {
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.paused)).toBe(true);
    }
  }
  await page.keyboard.press('2');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog').getByText('Bea Forward', { exact: true })).toBeVisible();
  await expect(page.getByRole('dialog').getByText('Alice Defender', { exact: true })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.keyboard.press('2');
  await expect(page.getByRole('option', { name: /Alice Defender/, selected: true })).toBeVisible();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Space');
  await expect(page.getByRole('option', { name: /Alice Defender/, selected: true })).toBeVisible();
  await expect(page.getByRole('option', { name: /Bea Forward/, selected: true })).toBeVisible();
  await page.keyboard.press('Enter');
  await page.getByLabel('Feedback').fill('Two players press together');
  await page.getByRole('button', { name: 'Change recipients' }).click();
  await page.keyboard.press('Enter');
  await expect(page.getByLabel('Feedback')).toHaveValue('Two players press together');
  await page.keyboard.press('Control+Enter');
  await expect(page.getByText('Two players press together', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Pause', exact: true })).toBeVisible();
  await page.keyboard.press('b');
  await expect(page.getByRole('status').filter({ hasText: 'Bookmark saved' })).toBeVisible();
  await expect(video).toHaveJSProperty('paused', false);
  expect(calls).toHaveLength(callsBeforePlayback);
  await page.context().setOffline(false);
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  await page.getByRole('button', { name: 'Private bookmarks', exact: true }).click();
  await page.getByRole('button', { name: 'Edit description' }).click();
  await page.getByLabel('Bookmark description').fill('PRIVATE MARKER');
  await page.getByRole('button', { name: 'Save description' }).click();
  await expect(page.getByText('PRIVATE MARKER')).toBeVisible();
  await page.getByRole('button', { name: 'Jump', exact: true }).click();
  await page.getByRole('button', { name: 'Create annotation', exact: true }).click();
  await page.getByRole('option', { name: 'Entire team', exact: true }).click();
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await page.getByLabel('Feedback').fill('Everyone stay compact');
  await page.keyboard.press('Control+Enter');
  await expect(page.getByRole('dialog')).toHaveCount(0);

  await expect(page.getByRole('combobox', { name: 'Local recording', exact: true })).toContainText('Second camera.mp4');
  await page.getByRole('combobox', { name: 'Local recording', exact: true }).selectOption({ label: 'Second camera.mp4' });
  await position(page, 2);
  await page.keyboard.press('1');
  await expect(page.getByRole('option', { name: 'Entire team', selected: true })).toBeVisible();
  await page.keyboard.press('Enter');
  await page.getByLabel('Feedback').fill('Recover this unfinished draft');
  await expect.poll(() => page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve) => { const request = indexedDB.open('gamereview-analysis-studio'); request.onsuccess = () => resolve(request.result); });
    try {
      const request = db.transaction('sessions').objectStore('sessions').getAll();
      const records = await new Promise<{ session: StudioSession }[]>((resolve) => { request.onsuccess = () => resolve(request.result); });
      return records[0]?.session.draft?.text;
    } finally { db.close(); }
  })).toBe('Recover this unfinished draft');
  await page.reload();
  await page.getByLabel('Saved session').selectOption({ label: 'Coach tape' });
  await expect(page.getByRole('combobox', { name: 'Local recording', exact: true })).toHaveValue(await page.getByRole('option', { name: /Second camera.mp4 \(file needed\)/ }).getAttribute('value') ?? '');
  await page.getByLabel('Reselect original file').setInputFiles(media('wrong.mp4'));
  await expect(page.getByRole('alert')).toContainText('does not match');
  await page.getByLabel('Reselect original file').setInputFiles(media('renamed.mp4', fixtureTwo));
  await expect(page.getByRole('status').filter({ hasText: 'reattached' })).toBeVisible();
  await page.getByRole('button', { name: 'Resume unfinished annotation' }).click();
  await expect(page.getByRole('option', { name: 'Entire team', selected: true })).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(page.getByLabel('Feedback')).toHaveValue('Recover this unfinished draft');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Resume unfinished annotation' })).toHaveCount(0);
  await expect(page.getByText('Everyone stay compact', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Private bookmarks', exact: true }).click();
  await expect(page.getByText('PRIVATE MARKER')).toBeVisible();

  await page.getByRole('button', { name: 'Export CSV', exact: true }).click();
  const exportLink = page.getByRole('link', { name: 'Coach-tape.csv' });
  const text = await page.evaluate(async (url) => (await fetch(url!)).text(), await exportLink.getAttribute('href'));
  expect(parseNotesCsv(text).map(({ text }) => text)).toEqual(['Cover the wing','Two players press together','Everyone stay compact']);
  expect(text).not.toContain('PRIVATE MARKER');
  await page.getByRole('button', { name: 'Delete bookmark', exact: true }).click();
  await expect(page.getByText('PRIVATE MARKER')).toHaveCount(0);
});

for (const viewing of ['native fullscreen', 'expanded fallback'] as const) {
  test(`keeps Studio play and annotations in ${viewing}`, async ({ page }) => {
    const fallback = viewing === 'expanded fallback';
    await authFixtures(page);
    await page.goto('/app/studio');
    await signIn(page);
    await createSession(page, 'Immersive session');
    await page.getByLabel('Select local video files').setInputFiles(media('Camera.mp4'));
    const video = await position(page, 3.2);
    const player = page.getByRole('region', { name: 'Local recording player' });
    const popup = player.getByRole('dialog');
    const search = popup.getByLabel('Search players');
    const feedback = popup.getByLabel('Feedback');
    const start = popup.getByLabel('Start', { exact: true });
    const end = popup.getByLabel('End', { exact: true });
    const snapshot = () => video.evaluate((node: HTMLVideoElement) => ({
      paused: node.paused, at: node.currentTime, speed: node.playbackRate, transform: node.style.transform,
    }));

    await page.keyboard.press('2');
    await page.getByLabel('Search players').fill('alice');
    await page.keyboard.press('Enter');
    await page.getByLabel('Feedback').fill('Remember Alice');
    await page.getByRole('button', { name: 'Save & Resume', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await page.getByRole('button', { name: 'Pause', exact: true }).click();
    await page.getByLabel('Speed').selectOption('0.25');
    await position(page, 3.2);
    if (fallback) await player.evaluate((node) => Object.defineProperty(node, 'requestFullscreen', { value: undefined }));
    await player.getByRole('button', { name: 'Fullscreen', exact: true }).click();
    const immersed = () => player.evaluate((node, expanded) =>
      expanded ? node.classList.contains('video-expanded') : document.fullscreenElement === node, fallback);
    await expect.poll(immersed).toBe(true);
    await expect(player).toBeFocused();
    await player.getByRole('button', { name: 'Zoom in' }).click();
    const beforePan = await snapshot();
    const viewport = (await page.getByLabel('Video viewport').boundingBox())!;
    const x = viewport.x + viewport.width / 2;
    const y = viewport.y + viewport.height * 0.4;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 24, y + 15);
    await page.mouse.up();
    await expect.poll(async () => (await snapshot()).transform).not.toBe(beforePan.transform);
    const beforeCapture = await snapshot();
    await page.keyboard.press('2');
    await expect(popup).toBeVisible();
    await expect(search).toBeFocused();
    await expect(popup.getByRole('option', { name: /Alice Defender/, selected: true })).toBeVisible();
    await page.keyboard.press('Enter');
    await expect(feedback).toBeFocused();
    await expect(start).toHaveValue('00:00:00');
    await expect(end).toHaveValue('00:00:03.200');
    await page.keyboard.type('Fullscreen feedback');
    await start.fill('00:00:00.500');
    await end.fill('00:00:02');
    await popup.getByRole('button', { name: 'Change recipients' }).click();
    await expect(search).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Space');
    await page.keyboard.press('ArrowUp');
    await expect(popup.getByRole('option', { name: /Alice Defender/, selected: true })).toBeVisible();
    await expect(popup.getByRole('option', { name: /Bea Forward/, selected: true })).toBeVisible();
    await page.keyboard.press('Enter');
    await expect(feedback).toBeFocused();
    await expect(feedback).toHaveValue('Fullscreen feedback');
    await expect(start).toHaveValue('00:00:00.500');
    await expect(end).toHaveValue('00:00:02');
    await popup.getByRole('button', { name: 'Preview segment' }).click();
    await expect.poll(async () => (await snapshot()).at).toBeLessThan(2);
    expect(await immersed()).toBe(true);
    await expect(popup).toBeVisible();
    await feedback.focus();
    await page.keyboard.press('Control+Enter');
    await expect(popup).toHaveCount(0);
    await expect(player).toBeFocused();
    await expect.poll(async () => (await snapshot()).at).toBeGreaterThanOrEqual(beforeCapture.at);
    await expect.poll(async () => (await snapshot()).paused).toBe(false);
    expect(await snapshot()).toMatchObject({ speed: beforeCapture.speed, transform: beforeCapture.transform });
    expect(await immersed()).toBe(true);

    await page.keyboard.press('2');
    await expect(search).toBeFocused();
    await expect.poll(async () => (await snapshot()).paused).toBe(true);
    await page.keyboard.press('Enter');
    await expect(feedback).toBeFocused();
    await page.keyboard.type('Discarded text');
    await page.keyboard.press('Escape');
    await expect(popup).toHaveCount(0);
    await expect(player).toBeFocused();
    expect(await immersed()).toBe(true);
    await expect.poll(async () => (await snapshot()).paused).toBe(false);
    await page.keyboard.press('Space');
    await expect.poll(async () => (await snapshot()).paused).toBe(true);
    await page.keyboard.press('2');
    await expect(popup).toBeVisible();
    await popup.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(popup).toHaveCount(0);
    expect(await immersed()).toBe(true);
    await player.getByRole('button', { name: 'Exit fullscreen' }).click();
    await expect.poll(immersed).toBe(false);
    await expect(page.getByText('Fullscreen feedback', { exact: true })).toBeVisible();
    await expect(page.getByText('Discarded text', { exact: true })).toHaveCount(0);
  });
}

test('keeps a failed local save editable and supports editing and deleting a saved annotation', async ({ page }) => {
  await authFixtures(page, 'admin');
  await page.goto('/app/studio');
  await signIn(page);
  await createSession(page, 'Storage retry');
  await page.getByLabel('Select local video files').setInputFiles(media('Camera.mp4'));
  await position(page, 2);
  await page.keyboard.press('n');
  await page.getByRole('option', { name: 'Entire team' }).click();
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await page.getByLabel('Feedback').fill('Finish the run');
  await page.evaluate(() => {
    const original = IDBDatabase.prototype.transaction;
    IDBDatabase.prototype.transaction = function (...args) {
      if (args[1] === 'readwrite') throw new DOMException('Storage limit reached', 'QuotaExceededError');
      return original.apply(this, args);
    };
    Object.defineProperty(window, 'restoreStudioTransactions', { value: () => { IDBDatabase.prototype.transaction = original; } });
  });
  await page.keyboard.press('Control+Enter');
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText('Storage');
  await expect(page.getByLabel('Feedback')).toHaveValue('Finish the run');
  await page.evaluate(() => (window as typeof window & { restoreStudioTransactions?: () => void }).restoreStudioTransactions?.());
  await page.keyboard.press('Control+Enter');
  await expect(page.getByText('Finish the run', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Edit annotation' }).click();
  await page.keyboard.press('Enter');
  await page.getByLabel('Feedback').fill('Finish the diagonal run');
  await page.getByLabel('Start', { exact: true }).fill('00:00:00.525');
  await page.keyboard.press('Control+Enter');
  await expect(page.getByText('Finish the diagonal run', { exact: true })).toBeVisible();
  page.once('dialog', (dialog) => void dialog.accept());
  await page.getByRole('button', { name: 'Delete annotation' }).click();
  await expect(page.getByText('Finish the diagonal run', { exact: true })).toHaveCount(0);
});

const match = {
  id: matchId, opponent: 'Rovers', date: '2026-11-25', status: 'published', deleting: false, competition: null, result: null, venue: null,
  recordings: [{ id: uploaded, title: 'Uploaded first half', importKey: 'VIDEO_001', name: 'original.mp4', status: 'ready' },
    { id: archived, title: 'Unavailable angle', importKey: 'VIDEO_002', name: 'archived.mp4', status: 'archived' }],
} as MatchDetail;

test('previews mapped notes, recovers a partial submission after reload and keeps bookmarks private', async ({ page }) => {
  await authFixtures(page);
  let invalid = true, failSecond = true;
  const imports: { csv: string; importId: string; mappings: { reference: string; recording: string }[]; publication: string }[] = [];
  const confirmed = new Set<string>();
  await page.route(`**${path}/matches`, (route) => route.fulfill({ json: { items: [match], next: null } }));
  await page.route(`**${path}/matches/${matchId}`, (route) => route.fulfill({ json: match }));
  await page.route(`**${path}/matches/${matchId}/csv/*`, async (route) => {
    const input = route.request().postDataJSON();
    expect(input.mappings).toEqual([{ reference: 'Camera reference.mp4', recording: uploaded }]);
    expect(input.csv).not.toContain('PURELY PRIVATE');
    const rows: ImportRow[] = parseNotesCsv(input.csv, input.mappings).map((row, index) => ({
      ...row, reference: row.recording, recording: uploaded, recordingTitle: 'Uploaded first half',
      players: [], audience: 'category', errors: invalid && index === 0 ? ['This player is no longer assigned to the category.'] : [],
    }));
    if (route.request().url().endsWith('/preview')) return route.fulfill({ json: { valid: !invalid, rows } });
    expect(input.publication).toBe('draft');
    imports.push(input);
    if (rows.length === 1 && failSecond) {
      failSecond = false;
      confirmed.add(input.importId);
      return route.abort('failed');
    }
    const replayed = confirmed.has(input.importId);
    confirmed.add(input.importId);
    return route.fulfill({ json: { imported: rows.length, replayed } });
  });
  await page.goto('/app/studio');
  await signIn(page);
  await createSession(page, 'Imported tape');
  await page.getByLabel('Select local video files').setInputFiles(media('Camera reference.mp4'));
  await position(page, 2);
  // Populate a realistic large session without repeating the already covered note editor workflow 51 times.
  await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve) => { const request = indexedDB.open('gamereview-analysis-studio'); request.onsuccess = () => resolve(request.result); });
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('sessions', 'readwrite');
      const store = tx.objectStore('sessions');
      const request = store.getAll();
      request.onsuccess = () => {
        const [row]: { session: StudioSession }[] = request.result;
        const recording = row!.session.recordings[0]!.id;
        row!.session.annotations = Array.from({ length: 51 }, (_, index) => ({
          id: crypto.randomUUID(), recording, startMs: 1000, endMs: 2000, recipients: 'ALL', text: `Feedback ${index + 1}`,
        }));
        row!.session.bookmarks = [{ id: crypto.randomUUID(), recording, at: 800, text: 'PURELY PRIVATE' }];
        store.put(row);
      };
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onabort = () => reject(tx.error);
    });
  });
  await page.reload();
  await page.getByLabel('Saved session').selectOption({ label: 'Imported tape' });
  await page.getByRole('button', { name: 'Match and submission' }).click();
  await page.getByLabel('Existing category match').selectOption(matchId);
  await page.getByRole('button', { name: 'Save match association', exact: true }).click();
  await expect(page.getByText('Match association saved.', { exact: true })).toBeVisible();
  await expect(page.getByRole('option', { name: /Unavailable angle/ })).toHaveCount(0);
  await page.getByRole('combobox', { name: 'Camera reference.mp4', exact: true }).selectOption(uploaded);
  await page.getByRole('button', { name: 'Preview submission', exact: true }).click();
  await expect(page.getByText('This player is no longer assigned to the category.').first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Confirm submission as drafts' })).toBeDisabled();
  invalid = false;
  await page.getByRole('button', { name: 'Preview submission', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Confirm submission as drafts' })).toBeEnabled();
  page.once('dialog', (dialog) => void dialog.accept());
  await page.getByRole('button', { name: 'Confirm submission as drafts' }).click();
  await expect(page.getByText('50 annotations confirmed', { exact: true })).toBeVisible();
  await expect(page.getByText(/unconfirmed outcome/)).toBeVisible();
  await page.reload();
  await page.getByLabel('Saved session').selectOption({ label: 'Imported tape' });
  await page.getByRole('button', { name: 'Match and submission' }).click();
  await page.getByRole('button', { name: 'Retry pending batches' }).click();
  await expect(page.getByText('51 annotations confirmed', { exact: true })).toBeVisible();
  expect(imports).toHaveLength(3);
  expect(imports[2]).toEqual(imports[1]);
  expect(confirmed.size).toBe(2);
  await expect(page.getByText('There are no unsubmitted annotations.')).toBeVisible();
  await expect(page.getByText(/Entire team · Submitted/)).toHaveCount(51);
  await page.getByRole('button', { name: 'Edit annotation', exact: true }).first().click();
  await page.keyboard.press('Enter');
  await page.getByLabel('Feedback').fill('Local-only changes after import');
  await page.keyboard.press('Control+Enter');
  await expect(page.getByText('Local-only changes after import', { exact: true })).toBeVisible();
  await expect(page.getByText('There are no unsubmitted annotations.')).toBeVisible();
  expect(imports).toHaveLength(3);
});
