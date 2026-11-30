import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { expect, test } from '@playwright/test';
import type { MatchRecording, Note } from '../../shared/contracts/matches';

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
  const item = { id: match, opponent: 'Green Rovers', date: '2026-11-29', status: 'draft', deleting: false, version: '2026-11-29T00:00:00Z', archiving: false,
    competition: null, result: null, venue: null };
  const importKey = 'FIRST_HALF';
  const noteText = 'Close the passing lane';
  const secondId = 'a58701af-1f73-44fc-ace0-6d039a5860c3';
  const firstNoteId = 'f02b5031-7bf9-4cd3-a1f8-782001fc254e';
  const secondNoteId = 'e03b5031-7bf9-4cd3-a1f8-782001fc254e';
  const csv = `Video,Start,End,Players,Note\nCamera 1,00:00:01,00:00:02,ALL,${noteText}\nCamera 1,00:00:01,00:00:01.25,ALL,Hold shape`;
  let savedFile: Buffer | null = null;
  let recording: MatchRecording | undefined;
  let puts = 0;
  let restoreRequests = 0;
  let archived = false;
  let mediaGets = 0;
  let importId: string | undefined;
  let notes: Note[] = [];

  await page.route(`${auth}/**`, (route) => route.request().method() === 'OPTIONS'
    ? route.fulfill({ status: 204, headers: cors }) : route.fulfill({ headers: cors, json: user }));
  await page.route('**/api/v1/auth/password', (route) => route.fulfill({ json: { access_token: token, refresh_token: 'fixture-refresh' } }));
  await page.route('**/api/v1/me', (route) => route.fulfill({ json: {
    userId: user.id, displayName: 'Coach', username: 'coach',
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
    if (path === `/${match}`) {
      const recordings = recording ? [recording] : [];
      if (!archived && recording?.status === 'ready') recordings.push({
        ...recording, id: secondId, title: 'Second angle', name: 'second.mp4', importKey: 'SECOND', order: 1, durationMs: 1500,
      });
      return route.fulfill({ json: { ...item, status: archived ? 'archived' : item.status, storage, recordings } });
    }
    if (path.endsWith('/archive') && recording) {
      expect(request.postDataJSON()).toEqual({ confirm: true, version: item.version });
      archived = true;
      recording = { ...recording, status: 'archived' };
      savedFile = null;
      return route.fulfill({ json: { pending: false, progress: true } });
    }
    if (path.endsWith('/restore') && recording) {
      expect(path).toContain(recording.id);
      expect(request.postDataJSON()).toEqual({ size: clip.length, sha256: createHash('sha256').update(clip).digest('hex') });
      restoreRequests++;
      recording = { ...recording, status: 'uploading', restoration: true };
      return route.fulfill({ json: recording });
    }
    if (path.endsWith('/publish')) {
      expect(request.postDataJSON()).toEqual({ retentionDays: 14 });
      item.status = 'published';
      archived = false;
      return route.fulfill({ status: 204 });
    }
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
    const rows = [
      { id: firstNoteId, startMs: 1000, endMs: 2000, text: noteText },
      { id: secondNoteId, startMs: 1000, endMs: 1250, text: 'Hold shape' },
    ] as const;
    if (path.endsWith('/players')) return route.fulfill({ json: [] });
    if (path.endsWith('/notes')) {
      const filter = new URL(request.url()).searchParams.get('recording');
      return route.fulfill({ json: { items: notes.filter((note) => !filter || note.recording === filter), next: null } });
    }
    if (path.endsWith('/preview')) {
      const selected = request.postDataJSON()?.mappings?.[0]?.recording;
      expect(request.postDataJSON()).toMatchObject({ csv });
      return route.fulfill({ json: { valid: !!selected, rows: rows.map((row, index) => ({
        ...row, recording: selected ?? null, recordingTitle: selected ? 'First half' : null, reference: 'Camera 1', row: index + 2,
        audience: 'category', players: [], errors: selected ? [] : ['Choose an available recording'],
      })) } });
    }
    if (path.endsWith('/import')) {
      const data = request.postDataJSON();
      expect(data).toMatchObject({ csv, importId: expect.stringMatching(/^[a-f\d-]{36}$/),
        mappings: [{ reference: 'Camera 1', recording: recording?.id }] });
      if (!importId) {
        importId = data.importId;
        notes = rows.map((row) => ({ ...row, recording: recording!.id, audience: 'category', players: [] }));
        return route.abort();
      }
      expect(data.importId).toBe(importId);
      return route.fulfill({ json: { imported: 2, replayed: true } });
    }
    if (path.endsWith('/notes/delete-selected')) {
      expect(request.postDataJSON()).toEqual({ notes: [secondNoteId], confirm: true });
      notes = notes.filter((note) => note.id !== secondNoteId);
      return route.fulfill({ status: 204 });
    }
    if (path.endsWith('/notes/change-recording')) {
      const data = request.postDataJSON();
      expect(data.recording).toBe(secondId);
      if (data.notes.length === 2) {
        expect(data.notes).toEqual([firstNoteId, secondNoteId]);
        return route.fulfill({ json: { conflicts: [{ id: firstNoteId, endMs: 2000 }], durationMs: 1500 } });
      }
      expect(data.notes).toEqual([secondNoteId]);
      notes = notes.map((note) => note.id === secondNoteId ? { ...note, recording: secondId } : note);
      return route.fulfill({ json: { moved: 1 } });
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
  await page.getByText('Import analysis', { exact: true }).click();
  await page.getByLabel('UTF-8 notes CSV').setInputFiles({ buffer: Buffer.from(csv), name: 'notes.csv', mimeType: 'text/csv' });
  const camera = page.getByRole('combobox', { name: /Camera 1.*2 notes/ });
  await expect(camera).toHaveValue('');
  await expect(page.getByRole('button', { name: 'Confirm and append notes' })).toHaveCount(0);
  await camera.selectOption(recording!.id);
  await page.getByRole('button', { name: 'Confirm video selection' }).click();
  await expect(page.getByRole('cell', { name: 'First half', exact: true })).toHaveCount(2);
  expect(notes).toHaveLength(0);
  await page.getByRole('button', { name: 'Confirm and append notes' }).click();
  await expect(camera).toBeDisabled();
  await page.getByRole('button', { name: 'Retry confirmation' }).click();
  await expect(page.getByText('2 notes imported.')).toBeVisible();

  await page.locator('summary').filter({ hasText: 'Search & filters' }).click();
  await page.getByRole('combobox', { name: 'Filter by video' }).selectOption(recording!.id);
  await page.getByRole('button', { name: 'Filter notes' }).click();
  await page.getByRole('checkbox', { name: 'Select all visible notes' }).check();
  await expect(page.getByText('2 selected', { exact: true })).toBeVisible();
  await page.getByRole('combobox', { name: 'Target video' }).selectOption(secondId);
  await page.getByRole('button', { name: 'Change video' }).click();
  await expect(page.getByRole('alert')).toContainText(`${noteText} · ends 00:00:02`);
  expect(notes.every((note) => note.recording === recording!.id)).toBe(true);
  await page.getByRole('button', { name: 'Clear selection' }).click();
  await page.getByRole('checkbox', { name: 'Select note Hold shape' }).check();
  await page.getByRole('combobox', { name: 'Target video' }).selectOption(secondId);
  await page.getByRole('button', { name: 'Change video' }).click();
  await expect(page.getByText('1 note moved.')).toBeVisible();
  await expect(page.getByText('Hold shape', { exact: true })).toHaveCount(0);
  await page.getByRole('combobox', { name: 'Filter by video' }).selectOption(secondId);
  await page.getByRole('button', { name: 'Filter notes' }).click();
  await expect(page.getByText('Hold shape', { exact: true })).toBeVisible();
  await page.getByRole('checkbox', { name: 'Select note Hold shape' }).check();
  await expect(page.getByText('1 selected', { exact: true })).toBeVisible();
  page.once('dialog', (dialog) => dialog.dismiss());
  await page.getByRole('button', { name: 'Delete selected notes' }).click();
  await expect(page.getByText('Hold shape', { exact: true })).toBeVisible();
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: 'Delete selected notes' }).click();
  await expect(page.getByText('1 note deleted.')).toBeVisible();
  await expect(page.getByText('Hold shape', { exact: true })).toHaveCount(0);
  expect(mediaGets).toBe(0);
  await expect(page.locator('video')).toHaveCount(0);

  await page.getByRole('combobox', { name: 'Filter by video' }).selectOption('');
  await page.getByRole('button', { name: 'Filter notes' }).click();
  await expect(page.getByText(noteText, { exact: true })).toBeVisible();
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: 'Archive match', exact: true }).click();
  await expect(page.getByText('Match archived. Details and notes were kept.')).toBeVisible();
  const original = page.getByLabel('Original video', { exact: true });
  const modified = Buffer.from(clip);
  modified[modified.length - 1] = modified[modified.length - 1]! ^ 1;
  await original.setInputFiles({ name: 'wrong.mp4', mimeType: 'video/mp4', buffer: modified });
  await page.getByRole('button', { name: 'Restore video' }).click();
  await expect(page.getByRole('alert')).toContainText('SHA-256 does not match');
  expect(restoreRequests).toBe(0);
  await original.setInputFiles({ name: 'renamed.mp4', mimeType: 'video/mp4', buffer: clip });
  await page.getByRole('button', { name: 'Restore video' }).click();
  await expect(page.getByRole('alert')).toContainText('R2 did not expose ETag');
  expect(restoreRequests).toBe(1);
  await page.reload();
  await page.getByLabel('Original file').setInputFiles({ name: 'renamed-again.mp4', mimeType: 'video/mp4', buffer: clip });
  await page.getByRole('button', { name: 'Resume upload' }).click();
  await expect(page.getByText('Original video restored.')).toBeVisible();
  await page.getByRole('combobox', { name: 'Availability' }).selectOption('14');
  await page.getByRole('button', { name: 'Publish match again' }).click();
  await expect(page.getByText('Match published.')).toBeVisible();
  await expect(page.getByText(noteText, { exact: true })).toBeVisible();
  expect(restoreRequests).toBe(1);
});
