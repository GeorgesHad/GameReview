import Papa from 'papaparse';
import { maxBulkPlayers } from '../../../shared/contracts/accounts';

export type PlayerDraft = { displayName: string; username: string; password: string };

export function suggestedUsername(name: string) {
  const stem = name.normalize('NFKD').replace(/\p{Mark}/gu, '').toLowerCase().trim()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  return (stem.length < 3 ? `player${stem ? `-${stem}` : ''}` : stem).slice(0, 44);
}

export function generatedPassword() {
  // 64 symbols allow each byte to be converted without modulo bias.
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => alphabet[byte & 63]).join('');
}

export function playerDrafts(input: string, csv: boolean): PlayerDraft[] {
  if (new TextEncoder().encode(input).length > 16_384) throw new Error('Choose a CSV or pasted list smaller than 16 KiB.');
  let raw: string[][];
  if (csv) {
    const parsed = Papa.parse<string[]>(input, { delimiter: ',', skipEmptyLines: 'greedy', preview: maxBulkPlayers + 2 });
    const [header, ...rows] = parsed.data;
    if (header?.map((field) => field.trim().toLowerCase()).join(',') !== 'name,username,password'
      || parsed.errors.length || rows.some((row) => row.length !== 3)) throw new Error('Use the CSV header Name,Username,Password and exactly three fields per row.');
    raw = rows;
  } else raw = input.split(/\r?\n/).filter((line) => line.trim()).map((line) => [line]);
  if (!raw.length || raw.length > maxBulkPlayers) throw new Error(`Enter 1–${maxBulkPlayers} players per batch.`);
  const used = new Set(raw.map((row) => row[1]?.trim().toLowerCase()).filter(Boolean));
  return raw.map(([name, supplied, initial]) => {
    const displayName = name?.trim() ?? '';
    let username = supplied?.trim() ?? '';
    if (!username) {
      const base = suggestedUsername(displayName);
      username = base;
      for (let suffix = 2; used.has(username); suffix++) username = `${base}-${suffix}`;
      used.add(username);
    }
    return { displayName, username, password: initial || generatedPassword() };
  });
}

export function playerCsv(fields: string[], rows: string[][]) {
  return Papa.unparse({ fields, data: rows }, { escapeFormulae: true });
}
