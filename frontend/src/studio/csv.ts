import Papa from 'papaparse';
import { entityId } from '../../../shared/contracts/accounts';
import { maxCsvBytes, maxImportRecipients, maxImportRows, maxNoteLength, noteColumns, timestamp } from '../../../shared/contracts/matches';
import type { Annotation, StudioRecording } from './model';

export type CsvBatch = { csv: string; noteIds: string[]; references: string[] };
const encoder = new TextEncoder();
const serialize = (row: string[]) => Papa.unparse([row], { newline: '\r\n' });

export function studioCsv(notes: Annotation[], recordings: StudioRecording[]): CsvBatch[] {
  const header = serialize([...noteColumns]);
  const byId = new Map(recordings.map((recording) => [recording.id, recording]));
  const batches: CsvBatch[] = [];
  let bytes = encoder.encode(header).length;
  let csv = header;
  let ids: string[] = [];
  let refs = new Set<string>();
  function flush() {
    if (ids.length) batches.push({ csv, noteIds: ids, references: [...refs] });
    bytes = encoder.encode(header).length;
    csv = header;
    ids = [];
    refs = new Set();
  }
  for (const note of notes) {
    const source = byId.get(note.recording);
    const reference = source?.reference.trim();
    if (!source || !reference || reference.includes('\0') || !Number.isSafeInteger(note.startMs) || !Number.isSafeInteger(note.endMs)
      || note.startMs < 0 || note.endMs <= note.startMs || note.endMs > source.durationMs || note.endMs >= 360_000_000
      || !note.text.trim() || [...note.text.trim()].length > maxNoteLength || note.text.includes('\0')
      || (note.recipients !== 'ALL' && (!note.recipients.length || note.recipients.length > maxImportRecipients
        || new Set(note.recipients.map((id) => id.toLowerCase())).size !== note.recipients.length
        || note.recipients.some((id) => !entityId.safeParse(id).success)))) {
      throw new Error(`Review the annotation at ${timestamp(note.startMs)}. Its recording, timestamps, recipients, or feedback are invalid.`);
    }
    const row = '\r\n' + serialize([reference, timestamp(note.startMs), timestamp(note.endMs),
      note.recipients === 'ALL' ? 'ALL' : note.recipients.join(';'), note.text]);
    const size = encoder.encode(row).length;
    if (ids.length >= maxImportRows || bytes + size > maxCsvBytes) flush();
    if (bytes + size > maxCsvBytes) throw new Error(`The annotation at ${timestamp(note.startMs)} exceeds the CSV byte limit.`);
    bytes += size;
    csv += row;
    ids.push(note.id);
    refs.add(reference);
  }
  flush();
  return batches;
}

export function csvFilename(name: string, index: number, total: number) {
  const base = name.normalize('NFKC').replace(/[^\p{L}\p{N}_-]+/gu, '-').slice(0, 70).replace(/^-+|-+$/g, '') || 'analysis';
  return `${base}${total > 1 ? `-part-${String(index + 1).padStart(String(total).length, '0')}-of-${total}` : ''}.csv`;
}
