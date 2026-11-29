import Papa from 'papaparse';
import { entityId } from '../../../shared/contracts/accounts';
import { maxCsvBytes, maxImportRecipients, maxImportRows, parseTimestamp } from '../../../shared/contracts/matches';
import type { RecordingMapping } from '../../../shared/contracts/matches';
import { ApiError } from '../error';

const encoder = new TextEncoder();

export const noteColumns = ['Video', 'Start', 'End', 'Players', 'Note'] as const;

export function exportCsv(fields: readonly string[], data: (string | number)[][]) {
  return Papa.unparse({ fields: [...fields], data }, { escapeFormulae: true });
}

export function parseNotesCsv(csv: string, mappings: RecordingMapping[] = []) {
  if (csv.length > maxCsvBytes || (csv.length > Math.floor(maxCsvBytes / 3) && encoder.encode(csv).length > maxCsvBytes)) {
    throw new ApiError(413, 'CSV_TOO_LARGE', 'Choose a UTF-8 CSV no larger than 32 KiB.');
  }
  if (csv.includes('\0')) throw new ApiError(422, 'INVALID_CSV', 'The CSV contains a null character.');

  // Preview one extra row so a longer input is rejected instead of truncated.
  const parsed = Papa.parse<string[]>(csv, { delimiter: ',', skipEmptyLines: 'greedy', preview: maxImportRows + 2 });
  const [header, ...rows] = parsed.data;
  const names = header?.map((label) => label.trim());
  if (!names || names.length !== noteColumns.length || !noteColumns.every((name) => names.includes(name))) {
    throw new ApiError(422, 'CSV_HEADER', 'Use the columns Video, Start, End, Players and Note exactly once.');
  }
  if (!rows.length || rows.length > maxImportRows) {
    throw new ApiError(422, 'CSV_ROW_LIMIT', 'Each import must contain 1–50 note rows.');
  }
  const columns = noteColumns.map((name) => names.indexOf(name));
  const quoteErrors = new Set(parsed.errors.map((error) => error.row));
  const globalQuoteError = parsed.errors.some(({ row }) => row === undefined || row === 0 || row > rows.length);
  const records = rows.map((cells, index) => {
    const read = (column: number) => cells[columns[column]!] ?? '';
    const reference = read(0).trim();
    const audience = read(3).trim() === 'ALL' ? 'category' : 'assigned';
    const recipients = audience === 'category' ? [] : read(3).split(';').map((id) => id.trim().toLowerCase());
    const errors: string[] = [];
    if (cells.length !== noteColumns.length) errors.push('Expected five CSV fields.');
    if (quoteErrors.has(index + 1)) errors.push('This CSV row contains invalid quoting.');
    if (recipients.length > maxImportRecipients || recipients.some((id) => !entityId.safeParse(id).success)) {
      errors.push('Use up to 20 valid player membership UUIDs separated by semicolons, or ALL.');
    }
    if (index === 0 && globalQuoteError) errors.push('The CSV has invalid quoting. Check the header and quoted fields.');
    return {
      row: index + 2, recording: reference, startMs: parseTimestamp(read(1).trim()), endMs: parseTimestamp(read(2).trim()),
      audience, players: recipients.slice(0, maxImportRecipients), text: read(4).trim(), errors,
    };
  });
  const references = mappings.length ? new Set(records.map((row) => row.recording)) : null;
  const selected = new Map<string, string>();
  for (const { reference, recording } of mappings) {
    if (!references?.has(reference) || selected.has(reference)) {
      throw new ApiError(422, 'INVALID_VIDEO_MAPPING', 'Supply one recording per CSV video reference.');
    }
    selected.set(reference, recording.toLowerCase());
  }
  return records.map((row) => ({ ...row, targetRecording: selected.get(row.recording) }));
}

export function importContent(csv: string, mappings: RecordingMapping[]) {
  if (!mappings.length) return csv;
  const choices = mappings.map(({ reference, recording }) => [reference, recording.toLowerCase()] as const)
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
  return JSON.stringify([csv, choices]);
}
