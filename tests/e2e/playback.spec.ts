import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

const team = '8be46735-cf65-4baf-8610-a300114ecf48';
const category = 'df370e04-e410-4999-86c0-e73c014bbbe2';
const secondCategory = 'fb1370b3-b5df-4eb6-8fb9-6f57f2fc7526';
const match = 'f32ccddc-fb82-4ef4-9c00-24c60d3f066b';
const first = 'a58701af-1f73-44fc-ace0-6d039a5860c3';
const second = '0a8701af-1f73-44fc-ace0-6d039a5860c3';
const user = { id: '15d1490e-f758-4e1e-bcf2-c2d4fa63bf9d', aud: 'authenticated' };
const root = `/api/v1/teams/${team}/categories`;
const base = `${root}/${category}/matches`;
const auth = 'https://project-fixture.supabase.co';

async function rangeServer(file: string, throttle: boolean) {
  const { size } = await stat(file);
  const requests: { start: number; ranged: boolean; path: string }[] = [];
  let transferred = 0;
  const active = new Map<string, number>();
  const server = createServer((request, response) => {
    const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? '');
    const start = range ? Number(range[1]) : 0;
    const end = range?.[2] ? Math.min(size - 1, Number(range[2])) : size - 1;
    const path = (request.url ?? '').split('?')[0]!;
    requests.push({ start, ranged: !!range, path });
    active.set(path, (active.get(path) ?? 0) + 1);
    response.writeHead(range ? 206 : 200, {
      'Access-Control-Allow-Origin': 'http://127.0.0.1:4173', 'Access-Control-Expose-Headers': 'Content-Range',
      'Accept-Ranges': 'bytes', 'Content-Type': 'video/mp4', 'Cache-Control': 'private, no-store',
      'Content-Length': end - start + 1, ...(range && { 'Content-Range': `bytes ${start}-${end}/${size}` }),
    });
    const stream = createReadStream(file, { start, end });
    const send = async () => {
      for await (const chunk of stream) {
        if (response.destroyed) return;
        transferred += chunk.length;
        if (!response.write(chunk)) await new Promise<void>((resolve) => {
          const resume = () => { response.off('drain', resume); response.off('close', resume); resolve(); };
          response.once('drain', resume);
          response.once('close', resume);
        });
        if (throttle) await new Promise((resolve) => setTimeout(resolve, 12));
      }
      response.end();
    };
    void send().catch(() => response.destroy());
    response.on('close', () => {
      stream.destroy();
      active.set(path, (active.get(path) ?? 1) - 1);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Range server did not start');
  return {
    origin: `http://127.0.0.1:${address.port}`, size, requests, active: (path: string) => active.get(path) ?? 0, transferred: () => transferred,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
}

test('downloads a standalone note clip directly over bounded ranges and tracks only opened notes', async ({ page }) => {
  const largeFile = process.env.PLAYBACK_RANGE_MP4;
  const media = await rangeServer(largeFile ?? 'tests/fixtures/note-clip-avc-aac.mp4', false);
  try {
    const bounds = largeFile ? { startMs: 170500, endMs: 175260 } : { startMs: 4700, endMs: 5600 };
    const viewed: string[] = [];
    page.on('request', (request) => {
      if (new URL(request.url()).pathname.endsWith('/viewed')) viewed.push(new URL(request.url()).pathname.split('/').at(-2)!);
    });
    await setup(page, media.origin, largeFile ? 240_000 : 6000, !!largeFile, 'player', bounds);
    await expect(page.getByLabel('Video position')).toBeEnabled();
    const firstViewed = largeFile ? 'note-1' : 'note-2';
    expect(viewed).toEqual([firstViewed]);
    await expect.poll(() => media.active(`/${first}.mp4`)).toBe(0);
    const recordingBytes = media.transferred();
    await page.route(`**${base}/${match}/notes/*/clip`, (route) => route.fulfill({ json: {
      url: `${media.origin}/${first}.mp4`, asset: first, expiresIn: 1800, size: media.size,
      ...bounds,
    } }));
    expect(viewed).toEqual([firstViewed]);
    const note = page.locator('.review-note').filter({ hasText: 'Watch the space' });
    await page.getByRole('button', { name: 'Download clip for Watch the space' }).click();
    await expect(page.getByText(/Clip ready.*Starts .* seconds early/)).toBeVisible();
    expect(viewed).toEqual([firstViewed]);
    expect(media.requests.every((request) => request.ranged)).toBe(true);
    if (largeFile) {
      expect(media.transferred() - recordingBytes).toBeLessThan(media.size / 10);
      expect(media.requests.some((request) => request.start > media.size / 2)).toBe(true);
      console.info(`Clip extraction ranged ${media.transferred()} of ${media.size} bytes in ${media.requests.length} requests`);
    }
    const link = page.getByRole('link', { name: 'Save MP4' });
    const blobUrl = await link.getAttribute('href');
    const duration = await page.evaluate(async (url) => {
      const video = document.createElement('video');
      video.src = url!;
      try {
        await video.play();
        return video.duration;
      } finally { video.pause(); video.removeAttribute('src'); video.load(); }
    }, blobUrl);
    expect(duration).toBeCloseTo(largeFile ? 5.3 : 1.6, 1);
    const downloading = page.waitForEvent('download');
    await link.click();
    expect((await downloading).suggestedFilename()).toBe(`Green-Rovers-note-${bounds.startMs}ms.mp4`);
    await expect(page.getByLabel('Viewing status')).toBeHidden();
    await page.locator('summary').filter({ hasText: 'Note filters' }).click();
    await page.getByLabel('Viewing status').selectOption('unviewed');
    const unviewed = page.locator('.review-note').filter({ hasText: largeFile ? 'Late run' : 'Watch the space' });
    await unviewed.click();
    await expect(page.getByRole('heading', { name: 'My notes (1)' })).toBeVisible();
    const nav = page.getByRole('group', { name: 'Note navigation' });
    await expect(nav.getByText('Note 1 of 2')).toBeVisible();
    await nav.getByRole('button', { name: 'Next note' }).click();
    await expect(page.getByRole('complementary', { name: 'Active note' })).toContainText('Press together');
    await expect(nav.getByText('Note 2 of 2')).toBeVisible();
    await expect.poll(() => viewed).toEqual([firstViewed, largeFile ? 'note-2' : 'note-1', 'note-3']);
    await page.getByLabel('Viewing status').selectOption('viewed');
    await expect(page.getByRole('heading', { name: 'My notes (3)' })).toBeVisible();
    await expect(note.getByText('Viewed', { exact: true })).toBeVisible();
    await expect(note).not.toContainText('Coach Taylor');
  } finally { await media.close(); }
});

async function setup(page: Page, origin: string, durationMs = 6000, large = false, role: 'player' | 'coach' = 'player', noteBounds?: { startMs: number; endMs: number }, emptyNotes = false) {
  const jwtHeader = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const access = `${jwtHeader}.${Buffer.from(JSON.stringify({ sub: user.id, exp: Date.now() / 1000 + 1800 })).toString('base64url')}.fixture`;
  const signed: string[] = [];
  const summary = { id: match, opponent: 'Green Rovers', date: '2026-11-29', status: 'published', deleting: false,
    competition: 'Cup', result: '2–1', venue: 'home' };
  const recordings = [{ id: second, title: 'Second half', order: 2 }, { id: first, title: 'First half', order: 1 }]
    .map((item) => ({
      ...item, durationMs, status: 'ready', name: 'fixture.mp4', size: 31298, sha256: 'a'.repeat(64),
      importKey: `VIDEO_${item.order}`, busyUntil: null, expiresAt: null,
    }));
  const notes = [
    { id: 'note-3', startMs: 1000, endMs: 1600, recording: second, audience: 'category', text: 'Press together' },
    { id: 'note-2', startMs: large ? 220_000 : 2300, endMs: large ? 221_000 : 2900, recording: first, audience: 'assigned', text: 'Late run' },
    { id: 'note-1', startMs: large ? 65_000 : 1000, endMs: large ? 66_000 : 1600, recording: first, audience: 'assigned', text: 'Watch the space', ...noteBounds },
  ].map((note) => ({ ...note, players: [], publication: 'published', publisher: 'Coach Taylor' }));

  await page.route(`${auth}/**`, (route) => {
    const headers = { 'Access-Control-Allow-Origin': 'http://127.0.0.1:4173', 'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': 'apikey, authorization, content-type, x-client-info, x-supabase-api-version' };
    return route.request().method() === 'OPTIONS' ? route.fulfill({ status: 204, headers }) : route.fulfill({ json: user, headers });
  });
  await page.route('**/api/v1/auth/password', (route) => route.fulfill({ json: { access_token: access, refresh_token: 'fixture-refresh' } }));
  await page.route('**/api/v1/me', (route) => route.fulfill({ json: {
    userId: user.id, displayName: 'Player', username: 'player',
    teams: [{ id: team, name: 'Green FC', role, categories: [{ id: category, name: 'Senior' }, { id: secondCategory, name: 'Cup side' }] }],
  } }));
  await page.route(`**${root}/**`, async (route) => {
    const url = new URL(route.request().url());
    expect(route.request().headers().authorization).toBe(`Bearer ${access}`);
    if (url.pathname === base) return route.fulfill({ json: { items: [summary], next: null } });
    if (url.pathname === `${root}/${secondCategory}/matches`) return route.fulfill({ json: { items: [], next: null } });
    if (url.pathname === `${base}/${match}`) return route.fulfill({ json: { ...summary, recordings } });
    if (url.pathname === `${base}/${match}/notes`) {
      if (emptyNotes) return route.fulfill({ json: { items: [], next: null } });
      return route.fulfill({ json: url.searchParams.has('after') ? { items: notes.slice(1), next: null } : { items: notes.slice(0, 1), next: 'note-3' } });
    }
    if (url.pathname.endsWith('/viewed')) return route.fulfill({ json: { viewedAt: '2026-11-30T12:00:00Z' } });
    if (url.pathname === `${base}/${match}/players`) return route.fulfill({ json: [] });
    const playback = /\/recordings\/([^/]+)\/playback$/.exec(url.pathname)?.[1];
    if (playback) {
      signed.push(playback);
      return route.fulfill({ json: { url: `${origin}/${playback}.mp4`, expiresIn: 1800 } });
    }
    return route.fulfill({ status: 404 });
  });

  await page.goto('/app');
  await page.getByLabel('Username').fill('player');
  await page.getByLabel('Password').fill('fixture-password');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByLabel('Active category').selectOption(category);
  await expect(page.getByText(/2–1.*Cup/)).toBeVisible();
  const card = page.getByRole('link', { name: `${role === 'coach' ? 'Manage match' : 'Review match'} · Green Rovers` });
  await expect(card.locator('.match-pitch')).toBeVisible();
  await expect(card).toContainText('Senior');
  await expect(card).toContainText('2026-11-29');
  await expect(page.locator('video, img')).toHaveCount(0);
  expect(signed).toEqual([]);
  await card.click();
  await expect(page.getByRole('heading', { name: role === 'coach' ? 'Recordings' : emptyNotes ? 'My notes (0)' : 'My notes (3)' })).toBeVisible();
  return signed;
}

test('opens the full recording when the match has no available notes', async ({ page }) => {
  const media = await rangeServer('tests/fixtures/video-poc.mp4', false);
  try {
    const signed = await setup(page, media.origin, 6000, false, 'player', undefined, true);
    await expect(page.getByRole('button', { name: 'Watch match' })).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('button', { name: 'Watch my highlights' })).toBeDisabled();
    await expect(page.getByLabel('Video position')).toBeEnabled();
    await expect(page.getByLabel('Video position')).toHaveAttribute('max', '6');
    await expect(page.getByRole('group', { name: 'Note navigation' })).toHaveCount(0);
    expect(signed).toEqual([first]);
  } finally { await media.close(); }
});

test('generates a share link only on explicit staff request', async ({ page }) => {
  const media = await rangeServer('tests/fixtures/video-poc.mp4', false);
  try {
    let shares = 0;
    const shareRequests: string[] = [];
    page.on('request', (request) => {
      if (new URL(request.url()).pathname.endsWith('/share')) shareRequests.push(request.method());
    });
    const signed = await setup(page, media.origin, 6000, false, 'coach');
    await page.route(`**${base}/${match}/recordings/*/share`, (route) => {
      shares += 1;
      expect(route.request().method()).toBe('POST');
      expect(route.request().url()).toContain(`/${first}/share`);
      return route.fulfill({ json: { url: `${media.origin}/${first}.mp4?fixture=share`, expiresIn: 604800, expiresAt: '2026-12-09T12:00:00Z' } });
    });
    const row = page.locator('article').filter({ has: page.getByRole('heading', { name: 'First half', exact: true }) });
    const disclosure = row.getByText('Share recording', { exact: true });
    const generate = row.getByRole('button', { name: 'Generate download link' });
    await expect(generate).toBeHidden();
    await disclosure.click();
    await expect(generate).toBeVisible();
    expect(shares).toBe(0);
    expect(shareRequests).toEqual([]);
    await generate.click();
    await expect(row.getByLabel('Download link')).toHaveValue(`${media.origin}/${first}.mp4?fixture=share`);
    await expect(row.locator('time')).toHaveAttribute('datetime', '2026-12-09T12:00:00Z');
    await expect(row.getByRole('button', { name: 'Copy link' })).toBeVisible();
    await disclosure.click();
    await expect(row.getByLabel('Download link')).toBeHidden();
    expect(shares).toBe(1);
    expect(shareRequests).toEqual(['POST']);
    expect(signed).toEqual([]);
    expect(media.requests).toEqual([]);
  } finally { await media.close(); }
});

test('toggles playback at the center and skips at either edge with double taps', async ({ page, isMobile }) => {
  const media = await rangeServer('tests/fixtures/video-poc.mp4', false);
  try {
    const signed = await setup(page, media.origin);
    await page.getByRole('button', { name: 'Watch match' }).click();
    await page.getByLabel('Speed').selectOption('0.25');
    const viewport = page.getByLabel('Video viewport');
    await viewport.scrollIntoViewIfNeeded();
    const box = (await viewport.boundingBox())!;
    const y = box.y + box.height * 0.43;
    const tap = (x: number) => isMobile ? page.touchscreen.tap(x, y) : page.mouse.click(x, y);
    const double = async (x: number) => { if (isMobile) { await tap(x); await tap(x); } else await page.mouse.dblclick(x, y); };
    const video = page.locator('video');
    const center = box.x + box.width / 2;
    await expect(video).toHaveJSProperty('paused', false);
    await tap(center);
    await expect(video).toHaveJSProperty('paused', true);
    await video.evaluate((node) => {
      const media = node as HTMLVideoElement;
      media.currentTime = 3;
    });
    await double(box.x + box.width * 0.15);
    await expect(page.locator('.player-feedback')).toHaveText('−3s');
    await expect(video).toHaveJSProperty('paused', true);
    await expect.poll(() => video.evaluate((node) => (node as HTMLVideoElement).currentTime)).toBeCloseTo(0);
    await double(box.x + box.width * 0.85);
    await expect(page.locator('.player-feedback')).toHaveText('+3s');
    await expect(video).toHaveJSProperty('paused', true);
    await expect.poll(() => video.evaluate((node) => (node as HTMLVideoElement).currentTime)).toBeCloseTo(3);
    await double(box.x + box.width * 0.15);
    await expect.poll(() => video.evaluate((node) => (node as HTMLVideoElement).currentTime)).toBeCloseTo(0);
    const player = page.getByRole('region', { name: 'Video player' });
    await player.getByRole('button', { name: 'Skip forward 3 seconds' }).click();
    await expect.poll(() => video.evaluate((node) => (node as HTMLVideoElement).currentTime)).toBeCloseTo(3);
    await player.focus();
    await page.keyboard.press('ArrowLeft');
    await expect.poll(() => video.evaluate((node) => (node as HTMLVideoElement).currentTime)).toBeCloseTo(0);
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowRight');
    await expect.poll(() => video.evaluate((node) => (node as HTMLVideoElement).currentTime)).toBeCloseTo(6);
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('ArrowLeft');
    await expect.poll(() => video.evaluate((node) => (node as HTMLVideoElement).currentTime)).toBeCloseTo(0);
    const speed = player.getByLabel('Speed');
    await speed.focus();
    await page.keyboard.press('ArrowRight');
    await expect.poll(() => video.evaluate((node) => (node as HTMLVideoElement).currentTime)).toBeCloseTo(0);
    await player.focus();
    await page.keyboard.press('Space');
    await expect(video).toHaveJSProperty('paused', false);
    await double(box.x + box.width * 0.15);
    await expect(video).toHaveJSProperty('paused', false);
    await expect(page.locator('.player-feedback.back')).toHaveCount(0);
    expect(signed).toEqual([first, first]);
  } finally { await media.close(); }
});

test('reviews matching drafts alongside the video and moves between them across pages', async ({ page, isMobile }) => {
  const media = await rangeServer('tests/fixtures/video-poc.mp4', false);
  try {
    const signed = await setup(page, media.origin, 6000, false, 'coach');
    const draft = (id: string, recording: string, startMs: number, text: string) => ({
      id, recording, startMs, endMs: startMs + 800, text, publication: 'draft',
      audience: 'assigned', players: [{ id: user.id, name: 'Sam Defender' }],
    });
    const firstDraft = draft('draft-1', first, 1000, 'Press from the wing');
    const nextDraft = draft('draft-2', first, 2000, 'Press from midfield');
    const unavailable = draft('draft-3', 'unavailable', 2500, 'Press from archived recording');
    const last = draft('draft-4', second, 3100, 'Press in the second half');
    const cursors: string[] = [];
    await page.route((url) => url.pathname === `${base}/${match}/notes`, (route) => {
      const query = new URL(route.request().url()).searchParams;
      expect(query.get('q')).toBe('Press');
      const after = query.get('after');
      if (!after) return route.fulfill({ json: { items: [
        firstDraft, { ...nextDraft, id: 'published', text: 'Published press', publication: 'published' }, nextDraft,
      ], next: nextDraft.id } });
      expect(query.get('publication')).toBe('draft');
      cursors.push(after);
      return route.fulfill({ json: after === nextDraft.id ? { items: [unavailable], next: unavailable.id } : { items: [last], next: null } });
    });

    const filters = page.locator('summary').filter({ hasText: 'Search & filters' });
    await expect(page.getByLabel('Search note text')).toBeHidden();
    await filters.click();
    await page.getByLabel('Search note text').fill('Press');
    await page.getByRole('button', { name: 'Filter notes' }).click();
    const open = page.locator('.note-card').filter({ hasText: firstDraft.text }).getByRole('button', { name: 'Preview note' });
    await expect(open).toBeVisible();
    await filters.click();
    await expect(filters).toContainText('1 active');
    await open.click();
    const dialog = page.getByRole('dialog', { name: 'Review draft notes' });
    const feedback = dialog.getByRole('complementary', { name: 'Note feedback' });
    const slider = dialog.getByLabel('Video position');
    const video = dialog.getByLabel('Match video', { exact: true });
    const previous = dialog.getByRole('button', { name: 'Previous note' });
    const next = dialog.getByRole('button', { name: 'Next note' });
    await expect(feedback).toContainText(firstDraft.text);
    await expect(feedback).toContainText('Sam Defender');
    await expect(previous).toBeDisabled();
    await expect(slider).toBeEnabled();
    await expect(slider).toHaveValue('1');
    const videoBox = (await video.boundingBox())!;
    const feedbackBox = (await feedback.boundingBox())!;
    expect(isMobile ? feedbackBox.y > videoBox.y + videoBox.height : feedbackBox.x > videoBox.x + videoBox.width).toBe(true);
    await dialog.getByLabel('Speed').selectOption('1.5');
    await video.evaluate((node) => { node.dataset.original = 'true'; });

    await next.click();
    await expect(feedback).toContainText(nextDraft.text);
    await expect(slider).toHaveValue('2');
    await expect(video).toHaveAttribute('data-original', 'true');
    expect(signed).toEqual([first]);
    await next.click();
    await expect(feedback).toContainText(last.text);
    await expect(next).toBeDisabled();
    await expect(slider).toBeEnabled();
    await expect(slider).toHaveValue('3.1');
    expect(cursors).toEqual([nextDraft.id, unavailable.id]);
    expect(signed).toEqual([first, second]);
    await previous.click();
    await expect(feedback).toContainText(nextDraft.text);
    await expect(slider).toBeEnabled();
    await expect(slider).toHaveValue('2');
    await expect(dialog.getByLabel('Speed')).toHaveValue('1.5');
    await dialog.getByRole('button', { name: 'Fullscreen', exact: true }).click();
    const exit = dialog.getByRole('button', { name: 'Exit fullscreen' });
    await expect(exit).toBeVisible();
    await exit.click();
    await expect(feedback).toContainText(nextDraft.text);
    await dialog.getByRole('button', { name: 'Close preview' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(open).toBeFocused();
    await expect(filters).toContainText('1 active');
  } finally { await media.close(); }
});

for (const role of ['player', 'coach'] as const) {
  test(`uses the note range for the ${role} playback timeline`, async ({ page }) => {
    const media = await rangeServer('tests/fixtures/video-poc.mp4', false);
    const grant = Promise.withResolvers<void>();
    try {
      await setup(page, media.origin, 6000, false, role, { startMs: 1200, endMs: 2100 });
      await page.route(`**${base}/${match}/recordings/${first}/playback`, async (route) => {
        await grant.promise;
        await route.fulfill({ json: { url: `${media.origin}/${first}.mp4`, expiresIn: 1800 } });
      });
      if (role === 'coach') {
        await page.getByRole('button', { name: 'More notes' }).click();
        await page.locator('.note-card').filter({ hasText: 'Watch the space' }).getByRole('button', { name: 'Preview note' }).click();
      }
      const timeline = page.getByLabel('Video position');
      if (role === 'coach') await expect(timeline).toBeDisabled();
      await expect(timeline).toHaveAttribute('min', role === 'player' ? '0' : '1.2');
      await expect(timeline).toHaveAttribute('max', role === 'player' ? '0.9' : '2.1');
      await expect(timeline).toHaveValue(role === 'player' ? '0' : '1.2');
      await expect(timeline).toHaveAttribute('aria-valuetext', '00:00:00 of 00:00:00.900');
      grant.resolve();
      await expect(timeline).toBeEnabled();
      await expect(timeline).toHaveValue(role === 'player' ? '0' : '1.2');
      const video = page.getByLabel('Match video', { exact: true });
      await expect.poll(() => video.evaluate((node: HTMLVideoElement) => node.currentTime)).toBeCloseTo(1.2);
      if (role === 'player') {
        const player = page.getByRole('region', { name: 'Video player' });
        await player.getByRole('button', { name: 'Skip forward 3 seconds' }).click();
        await expect(timeline).toHaveValue('0.9');
        await expect(player.getByText('Note 1 of 3')).toBeVisible();
        await player.getByRole('button', { name: 'Skip back 3 seconds' }).click();
        await expect(timeline).toHaveValue('0');
      }
      await timeline.press('End');
      await expect(timeline).toHaveValue(role === 'player' ? '0.9' : '2.1');
      await expect.poll(() => video.evaluate((node: HTMLVideoElement) => node.currentTime)).toBeCloseTo(2.1);
      await timeline.press('Home');
      await expect(timeline).toHaveValue(role === 'player' ? '0' : '1.2');
      await page.getByRole('button', { name: 'Play', exact: true }).click();
      await expect(timeline).toHaveValue(role === 'player' ? '0.9' : '2.1');
      await expect(timeline).toHaveAttribute('aria-valuetext', '00:00:00.900 of 00:00:00.900');
      await expect(video).toHaveJSProperty('paused', true);
    } finally {
      grant.resolve();
      await media.close();
    }
  });
}

test('navigates bounded notes in the overlay and keeps full-recording playback and zoom', async ({ page, isMobile }) => {
  const media = await rangeServer('tests/fixtures/video-poc.mp4', false);
  try {
    const signed = await setup(page, media.origin);
    const video = page.locator('video');
    await expect(page.getByLabel('Video position')).toBeEnabled();
    await expect(video).toHaveJSProperty('paused', true);
    await expect(page.getByRole('complementary', { name: 'Active note' })).toContainText('Watch the space');
    await expect(page.getByRole('group', { name: 'Note navigation' })).toContainText('Note 1 of 3');
    await expect(page.getByRole('button', { name: 'Previous note' })).toBeDisabled();
    expect(signed).toEqual([first]);
    const note = (text: string) => page.locator('.review-note').filter({ hasText: text });
    await expect(page.getByRole('listitem').first()).toContainText('Watch the space');
    await expect(note('Press together')).toContainText('All players');

    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.setViewportSize({ width: isMobile ? 390 : 1000, height: 440 });
    const player = page.getByRole('region', { name: 'Video player' });
    await note('Late run').scrollIntoViewIfNeeded();
    await expect(player.getByLabel('Video viewport')).not.toBeInViewport();
    await note('Late run').click();
    await expect(player.getByLabel('Video viewport')).toBeInViewport();
    await expect(note('Late run')).toHaveAttribute('aria-current', 'true');
    await expect.poll(() => video.evaluate((item) => (item as HTMLVideoElement).currentTime)).toBeGreaterThanOrEqual(2.3);
    await expect.poll(() => video.evaluate((item) => (item as HTMLVideoElement).paused && Math.abs((item as HTMLVideoElement).currentTime - 2.9) < 0.12)).toBe(true);
    const viewport = page.getByLabel('Video viewport');
    const nav = page.getByRole('group', { name: 'Note navigation' });
    await expect(nav.getByText('Note 2 of 3')).toBeVisible();
    await expect(nav.getByRole('button', { name: 'Show note' })).toHaveAttribute('aria-expanded', 'false');
    await nav.getByRole('button', { name: 'Show note' }).click();
    const overlay = page.getByRole('complementary', { name: 'Active note' });
    await expect(overlay).toContainText('Late run');
    await expect(overlay).not.toContainText('Coach Taylor');
    await nav.getByRole('button', { name: 'Hide note' }).click();
    const before = signed.length;
    await expect.poll(() => media.active(`/${first}.mp4`)).toBe(0);
    const mediaBefore = media.requests.length;
    if (isMobile) {
      await viewport.scrollIntoViewIfNeeded();
      const box = (await viewport.boundingBox())!;
      const cdp = await page.context().newCDPSession(page);
      const y = box.y + box.height * 0.27;
      const x = box.x + box.width / 2;
      const points = (span: number) => [{ x: x - span, y, id: 1 }, { x: x + span, y, id: 2 }];
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: points(24) });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: points(52) });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await expect(video).not.toHaveCSS('transform', 'matrix(1, 0, 0, 1, 0, 0)');
    } else {
      await viewport.hover({ position: { x: 30, y: 65 } });
      await page.mouse.wheel(0, -1200);
      await expect(page.getByRole('button', { name: 'Reset zoom' })).toHaveText('4×');
      const box = (await viewport.boundingBox())!;
      await page.mouse.move(box.x + box.width / 2, box.y + box.height * 0.27);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width * 0.75, box.y + box.height * 0.65);
      await page.mouse.up();
      await expect(video).not.toHaveCSS('transform', 'matrix(4, 0, 0, 4, 0, 0)');
    }
    await page.getByRole('button', { name: 'Reset zoom' }).click();
    await expect(page.getByRole('button', { name: 'Reset zoom' })).toHaveCount(0);
    expect(signed).toHaveLength(before);
    expect(media.requests).toHaveLength(mediaBefore);
    await page.getByRole('button', { name: 'Fullscreen', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Exit fullscreen' })).toBeVisible();
    await nav.getByRole('button', { name: 'Previous note' }).click();
    await expect(overlay).toContainText('Watch the space');
    await expect(nav.getByText('Note 1 of 3')).toBeVisible();
    await expect(nav.getByRole('button', { name: 'Previous note' })).toBeDisabled();
    await page.getByRole('button', { name: 'Exit fullscreen' }).click();
    await nav.getByRole('button', { name: 'Next note' }).click();
    await expect(overlay).toContainText('Late run');
    await nav.getByRole('button', { name: 'Next note' }).click();
    await expect(overlay).toContainText('Press together');
    await expect(note('Press together')).toHaveAttribute('aria-current', 'true');
    await expect(nav.getByText('Note 3 of 3')).toBeVisible();
    await expect(nav.getByRole('button', { name: 'Next note' })).toBeDisabled();
    await expect.poll(() => video.evaluate((item) => (item as HTMLVideoElement).paused && Math.abs((item as HTMLVideoElement).currentTime - 1.6) < 0.12)).toBe(true);
    expect(signed).toEqual([first, second]);
    await expect(page.getByRole('button', { name: /Play all highlights|Next highlight|Zoom in|Zoom out/ })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Next note' })).toHaveCount(1);

    await page.getByRole('button', { name: 'Watch match' }).click();
    await expect(video).toHaveAttribute('src', new RegExp(first));
    await expect(page.getByLabel('Video position')).toBeEnabled();
    await video.evaluate((item) => { const media = item as HTMLVideoElement; media.currentTime = media.duration - 0.05; });
    await expect(video).toHaveAttribute('src', new RegExp(second));
    await page.getByRole('button', { name: 'Watch my highlights' }).click();
    await expect(video).toHaveAttribute('src', new RegExp(first));
    await expect(video).toHaveJSProperty('paused', true);
    await page.getByLabel('Active category').selectOption(secondCategory);
    await expect(page.getByText('No published matches in this category.')).toBeVisible();
  } finally { await media.close(); }
});

for (const role of ['player', 'coach'] as const) {
  test(`fits the ${role} video controls in portrait, landscape and fullscreen`, async ({ page }) => {
    const media = await rangeServer('tests/fixtures/video-poc.mp4', false);
    try {
      await setup(page, media.origin, 6000, false, role);
      if (role === 'coach') await page.getByRole('button', { name: 'Preview video' }).first().click();
      else await page.locator('.review-note').filter({ hasText: 'Late run' }).click();
      await expect(page.getByLabel('Video position')).toBeEnabled();
      const card = page.locator('.video-player');
      const viewport = page.getByLabel('Video viewport');
      const playerFits = () => card.evaluate((element) => ({
        horizontal: element.scrollWidth - element.clientWidth, vertical: element.scrollHeight - element.clientHeight,
      }));
      const lastControl = role === 'coach' ? page.getByRole('button', { name: 'Mute' })
        : page.getByRole('button', { name: 'Next note' });
      for (const [width, height] of [[320, 640], [390, 720], [844, 340]] as const) {
        await page.setViewportSize({ width, height });
        await expect(viewport).toHaveCSS('overflow', 'clip');
        expect(await playerFits()).toEqual({ horizontal: 0, vertical: 0 });
        await lastControl.scrollIntoViewIfNeeded();
        await expect(lastControl).toBeInViewport();

        await page.getByRole('button', { name: 'Fullscreen', exact: true }).click();
        await expect(page.getByRole('button', { name: 'Exit fullscreen' })).toBeVisible();
        await expect.poll(playerFits).toEqual({ horizontal: 0, vertical: 0 });
        await expect(lastControl).toBeInViewport();
        await expect(page.getByLabel('Video position')).toBeEnabled();
        await page.getByRole('button', { name: 'Exit fullscreen' }).click();
      }

      // The expanded fallback still allows access to controls on an unusually short screen.
      await card.evaluate((element) => Object.defineProperty(element, 'requestFullscreen', { value: undefined }));
      await page.setViewportSize({ width: 760, height: 240 });
      await page.getByRole('button', { name: 'Fullscreen', exact: true }).click();
      await expect(card).toHaveClass(/video-expanded/);
      await lastControl.scrollIntoViewIfNeeded();
      await expect(lastControl).toBeInViewport();
      expect((await playerFits()).horizontal).toBe(0);
      await page.getByRole('button', { name: 'Exit fullscreen' }).click();
    } finally { await media.close(); }
  });
}

test('uses real HTTP ranges when jumping to separate highlights', async ({ page }) => {
  const large = process.env.PLAYBACK_RANGE_MP4;
  const media = await rangeServer(large ?? 'tests/fixtures/video-poc.mp4', !!large);
  try {
    await setup(page, media.origin, large ? 240_000 : 6000, !!large);
    const video = page.locator('video');
    for (const [label, start, end] of [['Late run', large ? 220 : 2.3, large ? 221 : 2.9],
      ['Watch the space', large ? 65 : 1, large ? 66 : 1.6]] as const) {
      await page.locator('.review-note').filter({ hasText: label }).click();
      await expect.poll(() => video.evaluate((item) => (item as HTMLVideoElement).currentTime)).toBeGreaterThanOrEqual(start - 0.05);
      await expect.poll(() => video.evaluate((item, boundary) => (item as HTMLVideoElement).paused && Math.abs((item as HTMLVideoElement).currentTime - boundary) < 0.15, end)).toBe(true);
    }
    await expect.poll(() => media.active(`/${first}.mp4`)).toBe(0);
    expect(media.requests.some((request) => request.ranged)).toBe(true);
    if (large) {
      console.info(`Range fixture: ${media.transferred()} bytes served of ${media.size} across ${media.requests.length} requests`);
      expect(media.requests.some((request) => request.start > media.size / 2)).toBe(true);
      expect(media.transferred()).toBeLessThan(media.size / 2);

      await page.getByRole('button', { name: 'Watch match' }).click();
      await expect.poll(() => media.active(`/${first}.mp4`)).toBeGreaterThan(0);
      const originalRequests = media.requests.filter(({ path }) => path === `/${first}.mp4`).length;
      await page.getByRole('button', { name: 'Watch my highlights' }).click();
      await page.locator('.review-note').filter({ hasText: 'Press together' }).click();
      await expect(video).toHaveAttribute('src', new RegExp(second));
      await expect.poll(() => media.active(`/${first}.mp4`)).toBe(0);
      expect(media.requests.filter(({ path }) => path === `/${first}.mp4`)).toHaveLength(originalRequests);
    }
  } finally { await media.close(); }
});

test('overlays the clock and auto-hides controls without replacing or pausing the media', async ({ page, isMobile }) => {
  const media = await rangeServer('tests/fixtures/video-poc.mp4', false);
  try {
    const signed = await setup(page, media.origin);
    await page.getByRole('button', { name: 'Watch match' }).click();
    const video = page.locator('video');
    await expect(page.getByLabel('Video position')).toBeEnabled();
    await page.getByLabel('Speed').selectOption('0.5');
    await video.evaluate((node) => { node.setAttribute('data-original-player', 'true'); });
    await page.getByRole('button', { name: 'Fullscreen', exact: true }).click();
    const exit = page.getByRole('button', { name: 'Exit fullscreen' });
    const clock = page.getByLabel('Current playback time');
    await expect(exit).toBeVisible();
    await expect(page.locator('.player-controls')).toHaveCSS('opacity', '0');
    await expect(page.locator('.player-center-controls')).toHaveCSS('opacity', '0');
    await expect(clock).not.toHaveText('00:00:00');
    await expect.poll(() => video.evaluate((item) => (item as HTMLVideoElement).paused)).toBe(false);
    const stage = page.getByLabel('Video viewport');
    await page.getByRole('region', { name: 'Video player' }).press('Space');
    await expect(page.locator('.player-controls')).toHaveCSS('opacity', '1');
    await expect.poll(() => video.evaluate((item) => (item as HTMLVideoElement).paused)).toBe(true);
    const before = await video.evaluate((item) => (item as HTMLVideoElement).currentTime);
    await expect(clock).toBeInViewport();
    if (isMobile) {
      const box = (await stage.boundingBox())!;
      const center = { x: box.x + box.width / 2, y: box.y + box.height * 0.30 };
      const cdp = await page.context().newCDPSession(page);
      const pinch = (span: number) => [{ ...center, id: 1, x: center.x - span }, { ...center, id: 2, x: center.x + span }];
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: pinch(25) });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: pinch(65) });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await expect(video).not.toHaveCSS('transform', 'matrix(1, 0, 0, 1, 0, 0)');
      const transform = await video.evaluate((node) => getComputedStyle(node).transform);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ ...center, id: 3 }] });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: center.x + 70, y: center.y + 45, id: 3 }] });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await expect(video).not.toHaveCSS('transform', transform);
      await expect(video).toHaveJSProperty('paused', true);
    }
    await exit.click();
    await expect(video).toHaveAttribute('data-original-player', 'true');
    expect(await video.evaluate((item) => (item as HTMLVideoElement).currentTime)).toBeCloseTo(before, 2);
    expect(signed).toEqual([first, first]);
  } finally { await media.close(); }
});
