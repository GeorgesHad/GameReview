import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { resolveCategory, categoryPreferenceKey } from '../../frontend/src/application/category-selection';
import { playerDrafts, suggestedUsername } from '../../frontend/src/application/bulk-players';
import { password, username } from '../../shared/contracts/accounts';
import { storageLimit } from '../../backend/src/video-poc/config';

it('selects only an authorized saved category or the sole available category', () => {
  const a = { id: 'a', name: 'General' };
  const b = { id: 'b', name: 'Second' };
  expect(resolveCategory([], 'b')).toBeUndefined();
  expect(resolveCategory([a], 'b')).toBe(a);
  expect(resolveCategory([a, b], null)).toBeUndefined();
  expect(resolveCategory([a, b], 'gone')).toBeUndefined();
  expect(resolveCategory([a, b], 'b')).toBe(b);
  expect(categoryPreferenceKey('one', 'a')).not.toBe(categoryPreferenceKey('two', 'a'));
  expect(categoryPreferenceKey('one', 'a')).not.toBe(categoryPreferenceKey('one', 'b'));
});

it('suggests valid, collision-safe usernames and preserves explicitly entered passwords', () => {
  const rows = playerDrafts('\uFEFFName,Username,Password\r\n"Doré, Jo",,"pass12"\r\nDore Jo,,\r\nمدرب,,', true);
  expect(rows.map((row) => row.username)).toEqual(['dore-jo', 'dore-jo-2', 'player']);
  expect(rows[0]!.password).toBe('pass12');
  expect(rows.every((row) => username.safeParse(row.username).success && password.safeParse(row.password).success)).toBe(true);
  expect(suggestedUsername(' A ')).toBe('player-a');
  expect(() => playerDrafts(Array.from({ length: 31 }, () => 'Player').join('\n'), false)).toThrow('1–30');
  expect(() => playerDrafts('Name,Username\nJohn,john', true)).toThrow('Name,Username,Password');
});

it('keeps the dashboard as the only configured DEV storage source across deployments', () => {
  const workflow = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const wrangler = readFileSync(new URL('../../wrangler.jsonc', import.meta.url), 'utf8');
  expect(workflow).toMatch(/wrangler deploy --env dev[^\n]*--keep-vars/);
  expect(workflow + wrangler).not.toMatch(/VIDEO_POC_LIMIT_BYTES/);
  expect(storageLimit({ VIDEO_POC_LIMIT_BYTES: '9500000000' }, 'dev')).toBe(9_500_000_000);
  expect(storageLimit({}, 'dev')).toBe(250_000_000);
});
