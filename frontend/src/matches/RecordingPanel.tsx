import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { timestamp } from '../../../shared/contracts/matches';
import type { MatchDetail, MatchRecording, RecordingQuality } from '../../../shared/contracts/matches';
import { VideoPlayer } from '../playback/VideoPlayer';
import { RecordingShare } from './RecordingShare';
import { applicationApi } from '../application/api';
import { hashFile, uploadFile } from '../video-poc/upload';
import { send } from './api';
import { Capacity, formatBytes } from './Capacity';
import { QualityUpload } from './qualities/QualityUpload';
import { qualityLabels } from './qualities/presets';
import { qualityApi, transferQuality } from './qualities/transfer';

const videoStatus: Record<MatchRecording['status'], string> = {
  starting: 'Starting upload', uploading: 'Upload in progress', completing: 'Checking video',
  ready: 'Ready to watch', deleting: 'Removing video', archived: 'Archived',
};

export function RecordingPanel({ path, match, staff, refresh }: {
  path: string; match: MatchDetail; staff: boolean; refresh: () => void;
}) {
  const base = `${path}/recordings`;
  const editable = staff && match.status !== 'archived' && !match.archiving;
  const restoring = staff && match.status === 'archived' && !match.archiving;
  const draft = editable && match.status === 'draft';
  const storage = match.storage;
  const available = storage ? Math.max(0, storage.limit - storage.used - storage.reserved - (storage.cleanup ?? 0)) : 0;
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<{ label: string; fraction: number }>();
  const [preview, setPreview] = useState<string>();
  const [now, setNow] = useState(Date.now);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  useEffect(() => {
    if (!draft && !restoring) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [draft, restoring]);

  async function transfer(event: FormEvent<HTMLFormElement>, item?: MatchRecording) {
    event.preventDefault();
    if (active.current) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    const file = data.get('file');
    if (!(file instanceof File) || !file.size) return;
    const resume = item?.status === 'uploading' ? item : undefined;
    const restore = item && (restoring || item.restoration || item.status === 'archived') ? item : undefined;
    const title = String(data.get('title') ?? '').trim();
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setError('');
    setMessage('');
    setProgress({ label: 'Reading recording metadata', fraction: 0 });
    try {
      await uploadFile(file, {
        id: item?.id ?? crypto.randomUUID(),
        ...(restore && { restore }),
        ...(resume && { resume: { ...resume, status: 'uploading' } }),
        signal: controller.signal,
        available,
        report: (label, fraction) => setProgress({ label, fraction }),
        api: <T,>(route: string, init?: RequestInit) => {
          const body = !route && typeof init?.body === 'string' ? JSON.stringify({ ...JSON.parse(init.body), title }) : init?.body;
          return applicationApi<T>(`${base}${route}`, body === undefined ? init : { ...init, body });
        },
      });
      form.reset();
      setMessage(restore ? 'Original video restored.' : 'Recording uploaded and verified.');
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

  async function transferVariant(event: FormEvent<HTMLFormElement>, item: MatchRecording, quality: RecordingQuality) {
    event.preventDefault();
    if (active.current) return;
    const file = new FormData(event.currentTarget).get('file');
    if (!(file instanceof File) || !file.size) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setMessage('');
    setError('');
    setProgress({ label: 'Checking file identity', fraction: 0 });
    try {
      if (file.size !== quality.size) throw new Error('Select the exact saved file for this quality. Its size does not match.');
      if (quality.status === 'archived' && file.size > available) throw new Error('This quality exceeds available application storage.');
      const sha256 = await hashFile(file, controller.signal, (bytes) => setProgress({ label: 'Checking file identity', fraction: bytes / file.size }));
      if (sha256 !== quality.sha256) throw new Error('Select the exact saved file for this quality. Its SHA-256 does not match.');
      await transferQuality(base, item.id, quality.quality, file, sha256, controller.signal,
        (label, fraction) => setProgress({ label, fraction }));
      setMessage(`${qualityLabels[quality.quality]} uploaded and verified.`);
    } catch (cause) {
      if (controller.signal.aborted) setMessage('Upload paused. Select the exact saved file to resume.');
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
    if (!window.confirm(item.restoration ? 'Remove this restored video? Its notes will be kept.' : `Permanently remove "${item.title}" and release its storage?${warning}`)) return;
    if (preview === item.id) setPreview(undefined);
    void act(async () => {
      let result: { pending: true } | undefined;
      do {
        result = await send<{ pending: true } | undefined>(`${base}/${item.id}`, 'DELETE', { confirm: true, noteCount: notes });
      } while (result?.pending);
    }, item.restoration ? 'Restored footage removed. Notes were kept.' : 'Recording removed and storage released.');
  }

  return <section className="lab-panel space-y-4">
    <div className="flex flex-wrap items-baseline justify-between gap-3">
      <h2 className="text-xl font-semibold">Recordings</h2>
      {(editable || restoring) && <button className="lab-button" disabled={busy} onClick={refresh}>Refresh recordings</button>}
    </div>
    {storage && <Capacity storage={storage} />}
    {error && <p role="alert" className="lab-error">{error}</p>}
    {message && <p role="status">{message}</p>}
    {progress && <div className="space-y-2" role="status">
      <p>{progress.label} · {Math.round(progress.fraction * 100)}%</p>
      <progress className="block w-full" max={1} value={progress.fraction} />
      <button className="lab-button" onClick={() => active.current?.abort()}>Pause upload</button>
    </div>}
    {preview && <VideoPlayer key={preview} path={path} recordings={match.recordings.filter((item) => item.status === 'ready')}
      initialRecording={preview} mode="preview" close={() => setPreview(undefined)} />}
    {!match.recordings.length && <p>No recordings yet.</p>}
    {match.recordings.map((item, index) => {
      const leased = !!item.busyUntil && Date.parse(item.busyUntil) > now;
      const expired = Date.parse(item.expiresAt) <= now;
      return <article key={item.id} className="space-y-3 break-words border-t border-white/15 pt-4">
        <h3 className="text-lg font-semibold">{item.title}</h3>
        <p className="text-sm text-[#b9c7bc]">{timestamp(item.durationMs)}{staff && ` · ${item.status === 'uploading' && expired ? 'Check incomplete upload' : restoring && item.status === 'ready' ? 'Restored' : videoStatus[item.status]}`}</p>
        {staff && <details className="text-sm">
          <summary className="lab-link cursor-pointer">File details</summary>
          {!item.qualities && <p>{item.name} · {formatBytes(item.size)} ({item.size.toLocaleString()} bytes)</p>}
          <p>CSV video reference: {item.importKey}</p>
          {!item.qualities && <p className="break-all">SHA-256 {item.sha256}</p>}
          {leased && <p>Try again after {new Date(item.busyUntil!).toLocaleTimeString()}.</p>}
        </details>}
        {staff && item.qualities && <details className="text-sm" open={item.qualities.some((quality) => quality.status !== 'ready')}>
          <summary className="lab-link cursor-pointer">Recording qualities ({item.qualities.length})</summary>
          <ul className="mt-2 space-y-3">
            {item.qualities.map((quality) => {
              const working = !!quality.busyUntil && Date.parse(quality.busyUntil) > now;
              const lapsed = Date.parse(quality.expiresAt) <= now;
              const canManage = (draft || restoring) && (item.status !== 'deleting' || quality.status === 'deleting');
              const canTransfer = quality.status === 'archived' || !lapsed && (quality.status === 'starting' && !quality.busyUntil || quality.status === 'uploading');
              return <li key={quality.quality} className="space-y-2">
                <p><strong>{qualityLabels[quality.quality]}</strong>{quality.width && quality.height ? ` · ${quality.width} × ${quality.height}` : ''}
                  {' · '}{formatBytes(quality.size)} · {quality.primary ? 'Primary playback' : videoStatus[quality.status]}</p>
                <p>{quality.name}</p>
                {canManage && !working && canTransfer && <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => void transferVariant(event, item, quality)}>
                  <label className="lab-label">Exact file for {qualityLabels[quality.quality]}<input name="file" className="lab-input max-w-full" type="file" required /></label>
                  <button className="lab-button" disabled={busy}>{quality.status === 'archived' ? 'Restore quality' : 'Resume quality upload'}</button>
                </form>}
                {canManage && quality.status === 'completing' && <button className="lab-button" disabled={busy || working}
                  onClick={() => void act(() => qualityApi(base, quality.quality)(`/${item.id}/complete`, { method: 'POST' }), 'Quality verified.')}>Retry quality completion</button>}
                {canManage && quality.status !== 'ready' && quality.status !== 'archived' && <button className="lab-button" disabled={busy || working}
                  onClick={() => void act(() => send(`${base}/${item.id}/qualities/${quality.quality}`, 'DELETE', { confirm: true }), 'Quality reservation cleaned up. Its file can be retried.')}>
                  {quality.status === 'deleting' || lapsed ? 'Clean up quality' : 'Cancel this quality upload'}
                </button>}
                {working && <p>Try again after {new Date(quality.busyUntil!).toLocaleTimeString()}.</p>}
              </li>;
            })}
          </ul>
        </details>}
        {staff && item.status === 'ready' && match.status !== 'archived' && !match.deleting && !match.archiving &&
          (!match.expiresAt || Date.parse(match.expiresAt) > now) && <RecordingShare path={`${base}/${item.id}`} />}
        {editable && <div className="flex flex-wrap gap-2">
          <button className="lab-button" aria-label={`Move ${item.title} earlier`} disabled={busy || index === 0} onClick={() => move(index, -1)}>Move earlier</button>
          <button className="lab-button" aria-label={`Move ${item.title} later`} disabled={busy || index === match.recordings.length - 1} onClick={() => move(index, 1)}>Move later</button>
          {item.status === 'ready' && <button className="lab-button" disabled={busy} onClick={() => setPreview(item.id)}>Preview video</button>}
          {draft && <button className="lab-button" disabled={busy || leased} onClick={() => remove(item)}>
            {item.status === 'deleting' ? 'Retry cleanup' : item.restoration ? 'Remove restored footage' : item.status === 'ready' || item.status === 'archived' ? 'Delete recording' : 'Cancel and remove upload'}
          </button>}
          {!item.qualities && (draft || restoring) && item.status === 'completing' && <button className="lab-button" disabled={busy || leased}
            onClick={() => void act(() => send(`${base}/${item.id}/complete`, 'POST'), 'Recording verified.')}>Retry completion</button>}
        </div>}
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
        {!item.qualities && restoring && item.status === 'deleting' && !match.cleanupPending && <button className="lab-button" disabled={busy || leased} onClick={() => {
          void act(() => send(`${base}/${item.id}`, 'DELETE', { confirm: true, noteCount: item.noteCount ?? 0 }), 'This video is ready for another restoration.');
        }}>Retry cleanup</button>}
        {!item.qualities && (draft || restoring) && item.status === 'archived' && <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => void transfer(event, item)}>
          <label className="lab-label">Original video<input name="file" className="lab-input max-w-full" type="file" required /></label>
          <button className="lab-button" disabled={busy}>Restore video</button>
        </form>}
        {!item.qualities && (draft || restoring) && item.status === 'uploading' && <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => void transfer(event, item)}>
          <label className="lab-label">Original file<input name="file" className="lab-input max-w-full" type="file" accept={restoring || item.restoration ? undefined : ".mp4,video/mp4"} required /></label>
          <button className="lab-button" disabled={busy}>Resume upload</button>
        </form>}
      </article>;
    })}
    {draft && match.qualityUploads && <QualityUpload key={match.id} base={base} available={available} disabled={busy} refresh={refresh} />}
    {draft && !match.qualityUploads && <form className="space-y-3 border-t border-white/15 pt-4" onSubmit={(event) => void transfer(event)}>
      <h3 className="font-semibold">Add recording</h3>
      <label className="lab-label">Recording title<input name="title" className="lab-input" maxLength={160} placeholder="First half" required /></label>
      <label className="lab-label">MP4 file<input name="file" className="lab-input max-w-full" type="file" accept=".mp4,video/mp4" required /></label>
      <button className="lab-button lab-primary" disabled={busy}>Upload recording</button>
    </form>}
  </section>;
}
