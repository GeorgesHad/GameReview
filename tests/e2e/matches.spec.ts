import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { expect, test } from '@playwright/test';
import type { MatchRecording } from '../../shared/contracts/matches';

const team = '8be46735-cf65-4baf-8610-a300114ecf48';
const category = 'df370e04-e410-4999-86c0-e73c014bbbe2';
const match = 'f32ccddc-fb82-4ef4-9c00-24c60d3f066b';
const user = { id: '15d1490e-f758-4e1e-bcf2-c2d4fa63bf9d', aud: 'authenticated' };
const auth = 'https://project-fixture.supabase.co';
const r2 = 'https://private-match-r2.example.test';
const origin = 'http://127.0.0.1:4173';
const cors = { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Methods': 'GET, PUT, OPTIONS',
  'Access-Control-Allow-Headers': 'apikey, authorization, content-type, x-client-info, x-supabase-api-version' };
const base = `/api/v1/teams/${team}/categories/${category}/matches`;
const clipPath = 'tests/fixtures/video-poc.mp4';

test('recovers a match upload after reload and appends a previewed CSV without loading video', async ({ page }) => {
  const clip = await readFile(clipPath);
  const jwtHeader = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const token = `${jwtHeader}.${Buffer.from(JSON.stringify({ sub: user.id, exp: Date.now() / 1000 + 1800 })).toString('base64url')}.fixture`;
  const item = { id: match, opponent: 'Green Rovers', date: '2026-11-29', status: 'draft', deleting: false,
    competition: null, result: null, venue: null };
  const importKey = 'FIRST_HALF';
  const noteText = 'Close the passing lane';
  const csv = `Video,Start,End,Players,Note\n${importKey},00:00:01,00:00:02,ALL,${noteText}`;
  let savedFile: Buffer | null = null;
  let recording: MatchRecording | undefined;
  let puts = 0;
  let mediaGets = 0;
  let imported = false;

  await page.route(`${auth}/**`, (route) => route.request().method() === 'OPTIONS'
    ? route.fulfill({ status: 204, headers: cors }) : route.fulfill({ headers: cors, json: user }));
  await page.route('**/api/v1/auth/password', (route) => route.fulfill({ json: { access_token: token, refresh_token: 'fixture-refresh' } }));
  await page.route('**/api/v1/me', (route) => route.fulfill({ json: {
    userId: user.id, displayName: 'Coach', username: 'coach', videoLabTeamId: null,
    teams: [{ id: team, name: 'Green FC', role: 'coach', categories: [{ id: category, name: 'General' }] }],
  } }));
  await page.route(`${r2}/**`, async (route) => {
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    if (route.request().method() === 'PUT') {
      puts++;
      expect(route.request().headers().authorization).toBeUndefined();
      savedFile = route.request().postDataBuffer();
      // Store the part even when the browser cannot read its ETag.
      return route.fulfill({ status: 200, headers: cors });
    }
    mediaGets++;
    return route.fulfill({ status: 403, headers: cors });
  });

  await page.route(`**${base}**`, async (route) => {
    const request = route.request();
    expect(request.headers().authorization).toBe(`Bearer ${token}`);
    const path = new URL(request.url()).pathname.slice(base.length);
    if (path === '') {
      if (request.method() === 'POST') {
        expect(request.postDataJSON()).toMatchObject({ opponent: item.opponent, date: item.date });
        return route.fulfill({ status: 201, json: item });
      }
      return route.fulfill({ json: { items: [], next: null } });
    }
    const storage = { limit: 250_000_000, used: recording?.status === 'ready' ? clip.length : 0,
      reserved: recording?.status === 'uploading' ? clip.length : 0 };
    if (path === '/storage') return route.fulfill({ json: storage });
    if (path === `/${match}`) return route.fulfill({ json: { ...item, storage, recordings: recording ? [recording] : [] } });
    if (path.endsWith('/recordings')) {
      const data = request.postDataJSON();
      expect(data).toMatchObject({ title: 'First half', size: clip.length, sha256: createHash('sha256').update(clip).digest('hex') });
      recording = { ...data, importKey, order: 0, noteCount: 0, status: 'uploading', busyUntil: null, expiresAt: new Date(Date.now() + 5400_000).toISOString() };
      return route.fulfill({ json: recording });
    }
    if (path.endsWith('/parts')) return route.fulfill({ json: { completed: savedFile ? [1] : [] } });
    if (path.endsWith('/parts/1')) return route.fulfill({ json: { url: `${r2}/part`, expiresIn: 900 } });
    if (path.endsWith('/complete') && recording) {
      expect(savedFile).toEqual(clip);
      recording = { ...recording, status: 'ready' };
      return route.fulfill({ json: recording });
    }
    const note = { id: 'note-fixture', recording: recording?.id, recordingTitle: 'First half', reference: importKey, row: 2,
      startMs: 1000, endMs: 2000, audience: 'category', players: [], text: noteText, errors: [] };
    if (path.endsWith('/players')) return route.fulfill({ json: [] });
    if (path.endsWith('/notes')) return route.fulfill({ json: { items: imported ? [note] : [], next: null } });
    if (path.endsWith('/preview')) {
      expect(request.postDataJSON()).toEqual({ csv });
      return route.fulfill({ json: { valid: true, rows: [note] } });
    }
    if (path.endsWith('/import')) {
      expect(request.postDataJSON()).toMatchObject({ csv, importId: expect.stringMatching(/^[a-f\d-]{36}$/) });
      imported = true;
      return route.fulfill({ json: { imported: 1, replayed: false } });
    }
    return route.fulfill({ status: 404 });
  });

  await page.goto('/app');
  await page.getByLabel('Username').fill('coach');
  await page.getByLabel('Password').fill('fixture-password');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.locator('summary').filter({ hasText: 'Create match' }).click();
  await page.getByLabel('Opponent').fill(item.opponent);
  await page.getByLabel('Match date').fill(item.date);
  await page.getByRole('button', { name: 'Create match' }).click();
  await expect(page.getByRole('heading', { name: item.opponent })).toBeVisible();
  await page.getByLabel('Recording title').fill('First half');
  await page.getByLabel('MP4 file').setInputFiles(clipPath);
  await page.getByRole('button', { name: 'Upload recording' }).click();
  await expect(page.getByRole('alert')).toContainText('R2 did not expose ETag');
  await page.reload();
  await page.getByLabel('Original file').setInputFiles(clipPath);
  await page.getByRole('button', { name: 'Resume upload' }).click();
  await expect(page.getByText('Recording uploaded and verified.')).toBeVisible();
  expect(puts).toBe(1);
  await page.getByText('Import analysis CSV', { exact: true }).click();
  await page.getByLabel('UTF-8 notes CSV').setInputFiles({ buffer: Buffer.from(csv), name: 'notes.csv', mimeType: 'text/csv' });
  await page.getByRole('button', { name: 'Preview CSV' }).click();
  await expect(page.getByRole('cell', { name: noteText })).toBeVisible();
  await expect(page.getByRole('cell', { name: 'All category players' })).toBeVisible();
  expect(imported).toBe(false);
  await page.getByRole('button', { name: 'Confirm and append notes' }).click();
  await expect(page.getByText('1 note imported.')).toBeVisible();
  await expect(page.getByText(noteText, { exact: true })).toBeVisible();
  expect(mediaGets).toBe(0);
  await expect(page.locator('video')).toHaveCount(0);
});
