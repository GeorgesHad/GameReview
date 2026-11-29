import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { timestamp } from '../../../shared/contracts/matches';
import type { MatchDetail, MatchRecording } from '../../../shared/contracts/matches';
import type { SignedVideoUrl } from '../../../shared/contracts/video-poc';
import { applicationApi } from '../application/api';
import { uploadFile } from '../video-poc/upload';
import { send } from './api';
import { Capacity, formatBytes } from './Capacity';

export function RecordingPanel({ path, match, staff, refresh }: {
  path: string; match: MatchDetail; staff: boolean; refresh: () => void;
}) {
  const base = `${path}/recordings`;
  const editable = staff && match.status !== 'archived';
  const draft = editable && match.status === 'draft';
  const storage = match.storage;
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<{ label: string; fraction: number }>();
  const [preview, setPreview] = useState<{ id: string; url: string }>();
  const [mediaError, setMediaError] = useState(false);
  const [now, setNow] = useState(Date.now);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  useEffect(() => {
    if (!draft) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [draft]);

  async function transfer(event: FormEvent<HTMLFormElement>, resume?: MatchRecording) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const file = data.get('file');
    if (!(file instanceof File) || !file.size) return;
    if (resume && resume.status !== 'uploading') return;
    const title = String(data.get('title') ?? '').trim();
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setError('');
    setMessage('');
    setProgress({ label: 'Reading recording metadata', fraction: 0 });
    try {
      await uploadFile(file, {
        id: resume?.id ?? crypto.randomUUID(),
        ...(resume && { resume: { ...resume, status: 'uploading' } }),
        signal: controller.signal,
        available: storage ? storage.limit - storage.used - storage.reserved : 0,
        report: (label, fraction) => setProgress({ label, fraction }),
        api: <T,>(route: string, init?: RequestInit) => {
          const body = !route && typeof init?.body === 'string' ? JSON.stringify({ ...JSON.parse(init.body), title }) : init?.body;
          return applicationApi<T>(`${base}${route}`, body === undefined ? init : { ...init, body });
        },
      });
      form.reset();
      setMessage('Recording uploaded and verified.');
    } catch (cause) {
      if (controller.signal.aborted) setMessage('Upload paused. Refresh if needed, then select the original file to resume.');
      else setError((cause as Error).message);
    } finally {
      active.current = null;
      setBusy(false);
      setProgress(undefined);
      refresh();
    }
  }

  async function act(action: () => Promise<unknown>, success: string) {
    setBusy(true);
    setError('');
    setMessage('');
    try { await action(); setMessage(success); }
    catch (cause) { setError((cause as Error).message); }
    finally { setBusy(false); refresh(); }
  }

  function move(index: number, direction: number) {
    const ids = match.recordings.map((item) => item.id);
    const target = index + direction;
    [ids[index], ids[target]] = [ids[target]!, ids[index]!];
    void act(() => send(`${base}/order`, 'PATCH', { ids }), 'Recording order saved.');
  }

  function remove(item: MatchRecording) {
    const notes = item.noteCount ?? 0;
    const warning = notes ? ` This also permanently deletes ${notes} associated note${notes === 1 ? '' : 's'}.` : '';
    if (!window.confirm(`Permanently remove "${item.title}" and release its storage?${warning}`)) return;
    if (preview?.id === item.id) setPreview(undefined);
    void act(() => send(`${base}/${item.id}`, 'DELETE', { confirm: true, noteCount: notes }), 'Recording removed and storage released.');
  }

  async function play(item: MatchRecording) {
    setBusy(true);
    setError('');
    setMediaError(false);
    try {
      const { url } = await send<SignedVideoUrl>(`${base}/${item.id}/playback`, 'POST');
      setPreview({ id: item.id, url });
    } catch (cause) { setError((cause as Error).message); }
    finally { setBusy(false); }
  }

  return <section className="lab-panel space-y-4">
    <div className="flex flex-wrap items-baseline justify-between gap-3">
      <h2 className="text-xl font-semibold">Recordings</h2>
      {editable && <button className="lab-button" disabled={busy} onClick={refresh}>Refresh recordings</button>}
    </div>
    {storage && <Capacity storage={storage} />}
    {error && <p role="alert" className="lab-error">{error}</p>}
    {message && <p role="status">{message}</p>}
    {progress && <div className="space-y-2" role="status">
      <p>{progress.label} · {Math.round(progress.fraction * 100)}%</p>
      <progress className="block w-full" max={1} value={progress.fraction} />
      <button className="lab-button" onClick={() => active.current?.abort()}>Pause upload</button>
    </div>}
    {!match.recordings.length && <p>No recordings yet.</p>}
    {match.recordings.map((item, index) => {
      const leased = !!item.busyUntil && Date.parse(item.busyUntil) > now;
      const expired = Date.parse(item.expiresAt) <= now;
      return <article key={item.id} className="space-y-3 break-words border-t border-white/15 pt-4">
        <h3 className="text-lg font-semibold">{item.title}</h3>
        <p className="text-sm text-[#b9c7bc]">{timestamp(item.durationMs)}{staff && ` · ${item.status === 'uploading' && expired ? 'expired' : item.status} · ${item.importKey}`}</p>
        {staff && <details className="text-sm">
          <summary className="lab-link cursor-pointer">File details</summary>
          <p>{item.name} · {formatBytes(item.size)} ({item.size.toLocaleString()} bytes)</p>
          <p className="break-all">SHA-256 {item.sha256}</p>
          {leased && <p>Operation lease ends {new Date(item.busyUntil!).toLocaleTimeString()}.</p>}
        </details>}
        {editable && <div className="flex flex-wrap gap-2">
          <button className="lab-button" aria-label={`Move ${item.title} earlier`} disabled={busy || index === 0} onClick={() => move(index, -1)}>Move earlier</button>
          <button className="lab-button" aria-label={`Move ${item.title} later`} disabled={busy || index === match.recordings.length - 1} onClick={() => move(index, 1)}>Move later</button>
          {item.status === 'ready' && <button className="lab-button" disabled={busy} onClick={() => void play(item)}>Preview video</button>}
          {draft && <button className="lab-button" disabled={busy || leased} onClick={() => remove(item)}>
            {item.status === 'deleting' ? 'Retry cleanup' : item.status === 'ready' || item.status === 'archived' ? 'Delete recording' : 'Cancel and remove upload'}
          </button>}
          {draft && item.status === 'completing' && <button className="lab-button" disabled={busy || leased}
            onClick={() => void act(() => send(`${base}/${item.id}/complete`, 'POST'), 'Recording verified.')}>Retry completion</button>}
        </div>}
        {preview?.id === item.id && <>
          <video controls preload="metadata" playsInline src={preview.url} className="max-h-[60vh] w-full bg-black"
            onError={() => setMediaError(true)} aria-label={`Video preview for ${item.title}`} />
          {mediaError && <p className="lab-error" role="alert">The video could not load. Request a fresh preview or check the connection and MP4 format.</p>}
          <button className="lab-button" onClick={() => { setPreview(undefined); setMediaError(false); }}>Close preview</button>
        </>}
        {editable && item.status !== 'deleting' && <details><summary className="lab-link cursor-pointer">Rename recording</summary>
          <form className="mt-2 flex flex-wrap items-end gap-2" onSubmit={(event) => {
            event.preventDefault();
            const title = String(new FormData(event.currentTarget).get('title')).trim();
            void act(() => send(`${base}/${item.id}`, 'PATCH', { title }), 'Recording renamed.');
          }}>
            <label className="lab-label">Display title<input name="title" className="lab-input" defaultValue={item.title} maxLength={160} required /></label>
            <button className="lab-button" disabled={busy}>Save title</button>
          </form>
        </details>}
        {draft && item.status === 'uploading' && !expired && <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => void transfer(event, item)}>
          <label className="lab-label">Original file<input name="file" className="lab-input max-w-full" type="file" accept=".mp4,video/mp4" required /></label>
          <button className="lab-button" disabled={busy}>Resume upload</button>
        </form>}
      </article>;
    })}
    {draft && <form className="space-y-3 border-t border-white/15 pt-4" onSubmit={(event) => void transfer(event)}>
      <h3 className="font-semibold">Add recording</h3>
      <label className="lab-label">Recording title<input name="title" className="lab-input" maxLength={160} placeholder="First half" required /></label>
      <label className="lab-label">MP4 file<input name="file" className="lab-input max-w-full" type="file" accept=".mp4,video/mp4" required /></label>
      <button className="lab-button lab-primary" disabled={busy}>Upload recording</button>
    </form>}
  </section>;
}
