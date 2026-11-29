import { useState } from 'react';
import type { FormEvent } from 'react';
import { maxCsvBytes, timestamp } from '../../../shared/contracts/matches';
import type { ImportPreview, ImportResult } from '../../../shared/contracts/matches';
import { downloadCsv, send } from './api';

export function CsvPanel({ path, imported }: { path: string; imported: (message: string) => void }) {
  const [batch, setBatch] = useState<{ csv: string; id: string; preview: ImportPreview }>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function download(kind: string) {
    setError('');
    try { await downloadCsv(`${path}/${kind}`, `${kind}.csv`); }
    catch (cause) { setError((cause as Error).message); }
  }

  async function prepare(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const file = new FormData(event.currentTarget).get('csv');
    if (!(file instanceof File) || !file.size) return;
    setBusy(true);
    setError('');
    try {
      if (file.size > maxCsvBytes) throw new Error('Choose a CSV no larger than 32 KiB.');
      let csv: string;
      try { csv = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer()); }
      catch { throw new Error('Save the CSV as UTF-8 and try again.'); }
      const preview = await send<ImportPreview>(`${path}/preview`, 'POST', { csv });
      setBatch((current) => ({ csv, preview, id: current?.csv === csv ? current.id : crypto.randomUUID() }));
    } catch (cause) { setError((cause as Error).message); }
    finally { setBusy(false); }
  }

  async function confirm() {
    if (!batch?.preview.valid) return;
    setBusy(true);
    setError('');
    try {
      const result = await send<ImportResult>(`${path}/import`, 'POST', { csv: batch.csv, importId: batch.id });
      if ('imported' in result) {
        imported(`${result.imported} note${result.imported === 1 ? '' : 's'} imported.`);
        setBatch(undefined);
      } else {
        setBatch({ ...batch, preview: result });
        setError('The import could not be saved. Review the validation results. No notes were added.');
      }
    } catch (cause) { setError((cause as Error).message); }
    finally { setBusy(false); }
  }

  return <details className="space-y-4 border-t border-white/15 pt-4">
    <summary className="lab-link cursor-pointer font-semibold">Import analysis CSV</summary>
    <div className="flex flex-wrap gap-2">
      <button className="lab-button" onClick={() => void download('roster')}>Download roster CSV</button>
      <button className="lab-button" onClick={() => void download('recordings')}>Download recording references</button>
      <button className="lab-button" onClick={() => void download('template')}>Download sample notes CSV</button>
    </div>
    <p className="text-sm text-[#b9c7bc]">Use up to 50 notes and 32 KiB per CSV, with up to 20 players per row or ALL.</p>
    <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => void prepare(event)}>
      <label className="lab-label">UTF-8 notes CSV<input className="lab-input max-w-full" name="csv" type="file" accept=".csv,text/csv" required
        onChange={() => { setBatch(undefined); setError(''); }} /></label>
      <button className="lab-button" disabled={busy}>Preview CSV</button>
    </form>
    {error && <p className="lab-error" role="alert">{error}</p>}
    {batch && <div className="space-y-3">
      <p role="status">{batch.preview.valid ? `${batch.preview.rows.length} notes ready to append.` : 'Fix the rows below and preview the CSV again.'}</p>
      <div className="overflow-x-auto">
        <table className="w-full text-left text-sm">
          <thead><tr>{['Row', 'Recording', 'Range', 'Audience', 'Note', 'Validation'].map((column) => <th key={column} scope="col" className="p-2">{column}</th>)}</tr></thead>
          <tbody>{batch.preview.rows.map((row) => <tr key={row.row} className="border-t border-white/15 align-top">
            <td className="p-2">{row.row}</td>
            <td className="p-2">{row.recordingTitle ?? row.reference}</td>
            <td className="p-2">{row.startMs === null ? '?' : timestamp(row.startMs)} – {row.endMs === null ? '?' : timestamp(row.endMs)}</td>
            <td className="p-2">{row.audience === 'category' ? 'All category players' : row.players.map((item) => item.name).join(', ')}</td>
            <td className="min-w-30 whitespace-pre-wrap break-words p-2">{row.text}</td>
            <td className={`p-2 ${row.errors.length ? 'lab-error' : ''}`}>{row.errors.join(' ') || 'Valid'}</td>
          </tr>)}</tbody>
        </table>
      </div>
      {batch.preview.valid && <button className="lab-button lab-primary" disabled={busy} onClick={() => void confirm()}>{busy ? 'Importing…' : 'Confirm and append notes'}</button>}
    </div>}
  </details>;
}
