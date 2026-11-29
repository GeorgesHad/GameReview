import { expect, it } from 'vitest';
import { parseNotesCsv } from '../../backend/src/matches/csv';
import { maxCsvBytes } from '../../shared/contracts/matches';

it('keeps the CSV limit in UTF-8 bytes when the character count fits', () => {
  const start = 'Video,Start,End,Players,Note\nFirst Half,00:00:00,00:00:01,ALL,';
  const remaining = maxCsvBytes - start.length;
  const text = '界'.repeat(Math.floor(remaining / 3)) + 'a'.repeat(remaining % 3);
  expect(parseNotesCsv(start + text)).toMatchObject([{ text, errors: [] }]);
  expect(() => parseNotesCsv(start + text + 'a')).toThrow(expect.objectContaining({ code: 'CSV_TOO_LARGE' }));
});
