import { useEffect, useRef, useState } from 'react';
import type { MatchDetail, MatchSummary } from '../../../shared/contracts/matches';
import { applicationApi } from '../application/api';
import { studioCsv } from './csv';
import { openBatches, pendingNotes } from './model';
import type { ImportBatch, StudioSession } from './model';
import { availableMatches, deliverBatches, previewBatches, stableMappings } from './submission';

const matchLabel = (match: MatchSummary) => `${match.date} · ${match.opponent}`;

export function Submission({ session, path, close, update }: {
  session: StudioSession; path: string; close: () => void;
  update: (change: (current: StudioSession) => StudioSession) => Promise<StudioSession>;
}) {
  const unresolved = openBatches(session);
  const notes = pendingNotes(session);
  const [matches, setMatches] = useState<MatchSummary[]>();
  const [target, setTarget] = useState(session.match?.id ?? '');
  const [detail, setDetail] = useState<MatchDetail>();
  const [choices, setChoices] = useState<Record<string, string>>({});
  const [previews, setPreviews] = useState<Awaited<ReturnType<typeof previewBatches>>>();
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState(0);
  const work = useRef<AbortController>(null);
  const recordings = new Map(session.recordings.map((item) => [item.id, item]));
  const references = [...new Set(notes.map((note) => recordings.get(note.recording)?.reference).filter((item) => item !== undefined))];
  const ready = detail?.recordings.filter(({ status }) => status === 'ready') ?? [];
  const matchesTarget = matches?.find(({ id }) => id === target);
  const allValid = previews?.every(({ preview }) => preview.valid);
  const sawRejections = session.batches.some(({ status }) => status === 'rejected');

  useEffect(() => {
    const controller = new AbortController();
    void availableMatches(path, controller.signal).then((list) => {
      if (!controller.signal.aborted) setMatches(list);
    }).catch((cause: Error) => { if (!controller.signal.aborted) setError(cause.message); });
    return () => controller.abort();
  }, [path, retry]);

  const allowedTarget = matchesTarget?.id;
  const sessionRecordings = session.recordings;
  useEffect(() => {
    if (!allowedTarget) return;
    const controller = new AbortController();
    void applicationApi<MatchDetail>(`${path}/${allowedTarget}`, { signal: controller.signal }).then((match) => {
      if (controller.signal.aborted) return;
      setChoices(stableMappings(sessionRecordings.map(({ reference }) => reference), match));
      setDetail(match);
    }).catch((cause: Error) => { if (!controller.signal.aborted) setError(cause.message); });
    return () => controller.abort();
  }, [path, allowedTarget, sessionRecordings, retry]);

  useEffect(() => () => work.current?.abort(), []);

  async function run(action: (signal: AbortSignal) => Promise<void>) {
    if (work.current) return;
    const controller = new AbortController();
    work.current = controller;
    setBusy(true); setError(''); setStatus('');
    try { await action(controller.signal); }
    catch (cause) { if (!controller.signal.aborted) setError((cause as Error).message); }
    finally { if (!controller.signal.aborted) setBusy(false); work.current = null; }
  }

  function selectMatch(value: string) {
    setTarget(value); setDetail(undefined); setChoices({}); setPreviews(undefined); setError('');
  }

  async function associate() {
    if (!matchesTarget) { await update((current) => { const next = { ...current }; delete next.match; return next; }); }
    else await update((current) => ({ ...current, match: { id: matchesTarget.id, label: matchLabel(matchesTarget) } }));
  }

  async function send(batches: ImportBatch[], signal: AbortSignal) {
    await deliverBatches(path, batches, async (batch) => {
      await update((current) => ({ ...current, batches: current.batches.map((item) => item.id === batch.id ? batch : item) }));
    }, signal);
    if (!signal.aborted) setStatus('Submission finished. Review the batch results.');
  }

  async function confirm(signal: AbortSignal) {
    if (!matchesTarget || !previews?.length || !allValid || !window.confirm('Submit these annotations to the selected match as draft notes?')) return;
    const batches = previews.map(({ batch }) => batch);
    await update((current) => {
      const fresh = studioCsv(pendingNotes(current), current.recordings);
      if (openBatches(current).length || fresh.length !== batches.length || batches.some((batch, index) =>
        batch.csv !== fresh[index]?.csv || JSON.stringify(batch.noteIds) !== JSON.stringify(fresh[index]?.noteIds))) {
        throw new Error('The annotations changed after preview. Preview the current annotations before submitting.');
      }
      return { ...current, match: { id: matchesTarget.id, label: matchLabel(matchesTarget) }, batches: [...current.batches, ...batches] };
    });
    setPreviews(undefined);
    await send(batches, signal);
  }

  function clearReady() {
    if (!window.confirm('Discard the batches that have not been sent? The local annotations will be kept.')) return;
    void run(async () => { await update((current) => ({ ...current, batches: current.batches.filter(({ status }) => status !== 'ready') })); });
  }

  return <section className="lab-panel space-y-3" aria-labelledby="studio-submission">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 id="studio-submission" className="text-lg font-semibold">Match association and submission</h3>
      <button type="button" className="lab-button" onClick={close} disabled={busy}>Close submission</button>
    </div>
    <p className="text-sm text-[#b9c7bc]">Submit annotations as match drafts. Local footage and private bookmarks stay on this device.</p>
    {error && <p className="lab-error" role="alert">{error}</p>}
    {status && <p role="status">{status}</p>}
    {!matches && !error && <p role="status">Loading category matches…</p>}
    {error && !unresolved.length && <button type="button" className="lab-button" disabled={busy} onClick={() => { setError(''); setRetry((value) => value + 1); }}>Refresh matches and videos</button>}
    {matches && <div className="flex flex-wrap items-end gap-2">
      <label className="lab-label">Existing category match
        <select className="lab-input" value={matchesTarget ? target : ''} onChange={(event) => selectMatch(event.currentTarget.value)} disabled={busy || !!unresolved.length}>
          <option value="">No match selected</option>
          {matches.map((match) => <option key={match.id} value={match.id}>{matchLabel(match)}</option>)}
        </select>
      </label>
      <button type="button" className="lab-button" disabled={busy || !!unresolved.length || (matchesTarget?.id ?? '') === (session.match?.id ?? '')}
        onClick={() => void run(async () => { await associate(); setStatus('Match association saved.'); })}>Save match association</button>
    </div>}
    {target && matches && !matchesTarget && <p className="lab-error">The associated match is no longer available in this category. Select another match or keep working locally.</p>}
    {unresolved.length > 0 ? <div className="flex flex-wrap gap-2">
      <button type="button" className="lab-button lab-primary" disabled={busy} onClick={() => void run((signal) => send(unresolved, signal))}>Retry pending batches</button>
      {unresolved.some(({ status }) => status === 'ready') && <button type="button" className="lab-button" disabled={busy} onClick={clearReady}>Discard unsent batches</button>}
    </div> : detail && detail.id === target && <div className="space-y-2">
      {!notes.length ? <p>There are no unsubmitted annotations.</p> : !ready.length ? <p>This match has no available recordings. Export the annotations or return after uploading the matching footage through Matches.</p> : <>
        <p className="text-sm">Map the same footage and timeline for every local recording. Exact recording keys are matched automatically.</p>
        <div className="flex flex-wrap items-end gap-2">
          {references.map((reference) => <label className="lab-label min-w-0 max-w-full break-all" key={reference}>{reference}
            <select className="lab-input max-w-full" value={Object.hasOwn(choices, reference) ? choices[reference] : ''} disabled={busy}
              onChange={(event) => { setPreviews(undefined); setChoices({ ...choices, [reference]: event.currentTarget.value }); }}>
              <option value="">Choose an available recording</option>
              {ready.map((item) => <option key={item.id} value={item.id}>{item.title} · {item.name} · {item.importKey}</option>)}
            </select>
          </label>)}
        </div>
        <button className="lab-button" type="button" disabled={busy || references.some((reference) => !Object.hasOwn(choices, reference) || !choices[reference])}
          onClick={() => void run(async (signal) => {
            setPreviews(undefined);
            setPreviews(await previewBatches(path, detail.id, studioCsv(notes, session.recordings), choices, signal));
          })}>Preview submission</button>
        {previews && <div className="space-y-2" aria-label="Submission preview">
          {previews.map(({ batch, preview }, index) => <details key={batch.id} open={!preview.valid}>
            <summary className="lab-link cursor-pointer">Batch {index + 1} · {preview.rows.length} annotations · {preview.valid ? 'Ready' : 'Needs correction'}</summary>
            <ul className="space-y-1 pl-4 text-sm">
              {preview.rows.map((row) => <li key={row.row} className="break-words">
                <span className="font-medium">Row {row.row} · {row.recordingTitle ?? row.reference}</span> · {row.text}
                {!!row.errors.length && <span className="block lab-error">{row.errors.join(' ')}</span>}
              </li>)}
            </ul>
          </details>)}
          <button className="lab-button lab-primary" type="button" disabled={busy || !allValid}
            onClick={() => void run(confirm)}>Confirm submission as drafts</button>
          {!allValid && <p className="lab-error">Correct the listed annotations or recording mappings, then preview again.</p>}
        </div>}
      </>}
    </div>}
    {busy && <p role="status">Working on submission…</p>}
    {!!session.batches.length && <div aria-label="Submission batch results">
      <p className="font-medium">{session.batches.filter(({ status }) => status === 'confirmed').reduce((total, batch) => total + batch.noteIds.length, 0)} annotations confirmed</p>
      {sawRejections && <p className="text-sm">Rejected annotations can be corrected and previewed again.</p>}
      <ul className="space-y-1 text-sm">{session.batches.map((batch, index) => <li key={batch.id}>
        Batch {index + 1} · {batch.noteIds.length} annotations · {{ ready: 'Unsent', uncertain: 'Unconfirmed', rejected: 'Rejected', confirmed: 'Confirmed' }[batch.status]}
        {batch.issue && <p className="lab-error whitespace-pre-wrap">{batch.issue}</p>}
      </li>)}</ul>
    </div>}
  </section>;
}
