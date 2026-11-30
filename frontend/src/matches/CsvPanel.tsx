import { useState } from 'react';
import { maxCsvBytes, timestamp } from '../../../shared/contracts/matches';
import type { ImportPreview, ImportResult, MatchRecording, RecordingMapping } from '../../../shared/contracts/matches';
import { downloadCsv, send } from './api';

type Batch = { csv: string; id: string; preview: ImportPreview; choices: Map<string, string>; dirty: boolean };

export function CsvPanel({ path, recordings, imported }: {
  path: string; recordings: MatchRecording[]; imported: (message: string) => void;
}) {
  const [file, setFile] = useState<File>();
  const [batch, setBatch] = useState<Batch>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [retryOnly, setRetryOnly] = useState(false);
  const [publication, setPublication] = useState<'draft' | 'published'>('draft');
  const available = recordings.filter((item) => item.status === 'ready');
  const references = new Map<string, { count: number; resolved: string | null }>();
  for (const row of batch?.preview.rows ?? []) {
    if (row.reference) references.set(row.reference, { count: (references.get(row.reference)?.count ?? 0) + 1, resolved: row.recording });
  }
  const submittedMappings = (): RecordingMapping[] => [...(batch?.choices ?? [])]
    .map(([reference, recording]) => ({ reference, recording }));

  async function download(kind: string) {
    setError('');
    try { await downloadCsv(`${path}/${kind}`, `${kind}.csv`); }
    catch (cause) { setError((cause as Error).message); }
  }

  async function prepare(file: File) {
    setFile(file);
    setBatch(undefined);
    setPublication('draft');
    setBusy(true);
    setError('');
    try {
      if (file.size > maxCsvBytes) throw new Error('Choose a CSV no larger than 32 KiB.');
      let csv: string;
      try { csv = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer()); }
      catch { throw new Error('Save the CSV as UTF-8 and try again.'); }
      const preview = await send<ImportPreview>(`${path}/preview`, 'POST', { csv });
      setBatch({ csv, preview, id: crypto.randomUUID(), choices: new Map(), dirty: false });
    } catch (cause) { setError((cause as Error).message); }
    finally { setBusy(false); }
  }

  function select(reference: string, recording: string) {
    if (!batch) return;
    setBatch({ ...batch, choices: new Map(batch.choices).set(reference, recording), dirty: true });
  }

  async function validate() {
    if (!batch) return;
    setBusy(true);
    setError('');
    try {
      const preview = await send<ImportPreview>(`${path}/preview`, 'POST', { csv: batch.csv, mappings: submittedMappings() });
      setBatch({ ...batch, preview, dirty: false });
    } catch (cause) { setError((cause as Error).message); }
    finally { setBusy(false); }
  }

  async function confirm() {
    if (!batch?.preview.valid || batch.dirty) return;
    setBusy(true);
    setError('');
    try {
      const result = await send<ImportResult>(`${path}/import`, 'POST', { csv: batch.csv, importId: batch.id, mappings: submittedMappings(), publication });
      setRetryOnly(false);
      if ('imported' in result) {
        imported(`${result.imported} note${result.imported === 1 ? '' : 's'} imported.`);
        setBatch(undefined);
        setFile(undefined);
      } else {
        setBatch({ ...batch, preview: result });
        setError('The import could not be saved. Review the validation results. No notes were added.');
      }
    } catch (cause) {
      setRetryOnly(true);
      setError(`${(cause as Error).message} Retry confirmation to check or finish this import.`);
    } finally { setBusy(false); }
  }

  return <details className="space-y-4 border-t border-white/15 pt-4">
    <summary className="lab-link cursor-pointer font-semibold">Import analysis</summary>
    <div className="flex flex-wrap gap-2">
      <button className="lab-button" onClick={() => void download('roster')}>Download roster CSV</button>
      <button className="lab-button" onClick={() => void download('recordings')}>Download video references</button>
      <button className="lab-button" onClick={() => void download('template')}>Download sample notes CSV</button>
    </div>
    <p className="text-sm text-[#b9c7bc]">Use up to 50 notes and 32 KiB per CSV, with up to 20 players per row or ALL.</p>
    <label className="lab-label">UTF-8 notes CSV<input className="lab-input max-w-full" type="file" accept=".csv,text/csv"
      disabled={busy || retryOnly} onChange={(event) => {
        const selected = event.currentTarget.files?.[0];
        event.currentTarget.value = '';
        if (selected) void prepare(selected);
      }} /></label>
    {busy && !batch && <p role="status">Reading CSV…</p>}
    {error && <p className="lab-error" role="alert">{error}</p>}
    {!batch && file && !busy && <button className="lab-button" onClick={() => void prepare(file)}>Retry preview</button>}
    {batch && <div className="space-y-3">
      {references.size > 0 && <fieldset className="space-y-2" disabled={busy || retryOnly}>
        <legend className="font-semibold">Assign notes to videos</legend>
        {[...references].map(([reference, { count, resolved }]) => {
          const chosen = batch.choices.get(reference) ?? resolved;
          return <label className="lab-label max-w-full break-all" key={reference}>
            <span className="whitespace-pre-wrap">{reference}</span> <span>({count} {count === 1 ? 'note' : 'notes'})</span>
            <select className="lab-input max-w-full" value={available.some((item) => item.id === chosen) ? chosen ?? '' : ''}
              onChange={(event) => select(reference, event.target.value)}>
              <option value="" disabled>Select corresponding video</option>
              {available.map((item) => <option key={item.id} value={item.id}>{item.title} · {item.name} · {timestamp(item.durationMs)}</option>)}
            </select>
          </label>;
        })}
        {!available.length && <p>Upload a recording and wait for it to become available before importing.</p>}
        {batch.dirty && <button className="lab-button" onClick={() => void validate()}>Confirm video selection</button>}
      </fieldset>}
      {batch.dirty ? <p role="status">Confirm your video choices to check the note times.</p> : <>
        <p role="status">{batch.preview.valid ? `${batch.preview.rows.length} notes ready to append.` : 'Select a video for each reference and check the rows below.'}</p>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead><tr>{['Row', 'Recording', 'Range', 'Audience', 'Note', 'Validation'].map((column) => <th key={column} scope="col" className="p-2">{column}</th>)}</tr></thead>
            <tbody>{batch.preview.rows.map((row) => <tr key={row.row} className="border-t border-white/15 align-top">
              <td className="p-2">{row.row}</td>
              <td className="max-w-52 break-all p-2">{row.recordingTitle ?? row.reference}</td>
              <td className="p-2">{row.startMs === null ? '?' : timestamp(row.startMs)} – {row.endMs === null ? '?' : timestamp(row.endMs)}</td>
              <td className="p-2">{row.audience === 'category' ? 'All players' : row.players.map((item) => item.name).join(', ')}</td>
              <td className="min-w-30 whitespace-pre-wrap break-words p-2">{row.text}</td>
              <td className={`p-2 ${row.errors.length ? 'lab-error' : ''}`}>{row.errors.join(' ') || 'Valid'}</td>
            </tr>)}</tbody>
          </table>
        </div>
        {batch.preview.valid && <div className="flex flex-wrap items-end gap-2">
          <label className="lab-label">Import as<select className="lab-input" disabled={busy || retryOnly} value={publication}
            onChange={(event) => setPublication(event.target.value === 'published' ? 'published' : 'draft')}>
            <option value="draft">Drafts</option><option value="published">Published notes</option>
          </select></label>
          <button className="lab-button lab-primary" disabled={busy} onClick={() => void confirm()}>
            {busy ? 'Importing…' : retryOnly ? 'Retry confirmation' : 'Confirm and append notes'}
          </button>
        </div>}
      </>}
    </div>}
  </details>;
}
