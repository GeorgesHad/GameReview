import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MatchDetail, Note, NoteClipGrant, Page } from '../../../shared/contracts/matches';
import { ApplicationRequestError, applicationApi } from '../application/api';
import { FilterDisclosure } from '../application/FilterDisclosure';
import { VideoPlayer } from '../playback/VideoPlayer';

export function PlayerReview({ path, match }: { path: string; match: MatchDetail }) {
  const [requestedMode, setMode] = useState<'full' | 'highlights'>();
  const [notes, setNotes] = useState<Note[]>();
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const [filter, setFilter] = useState('all');
  const [viewError, setViewError] = useState('');
  const views = useRef(new Map<string, AbortController>());
  const download = useRef<AbortController | null>(null);
  const downloadUrl = useRef('');
  const [clip, setClip] = useState<{ id: string; progress: number; error?: string;
    ready?: { url: string; filename: string; lead: number; duration: number } }>();
  const recordings = useMemo(() => match.recordings.filter((item) => item.status === 'ready').sort((a, b) => a.order - b.order), [match.recordings]);
  const ordered = useMemo(() => {
    const order = new Map(recordings.map((recording, index) => [recording.id, index]));
    return (notes ?? []).filter((note) => order.has(note.recording)).sort((a, b) =>
      order.get(a.recording)! - order.get(b.recording)! || a.startMs - b.startMs || a.id.localeCompare(b.id));
  }, [recordings, notes]);
  const mode = requestedMode ?? (notes && ordered.length === 0 ? 'full' : 'highlights');
  const visibleNotes = ordered.filter((note) => filter === 'all' || (filter === 'viewed' ? note.viewedAt : !note.viewedAt));

  useEffect(() => {
    const pending = views.current;
    return () => {
      pending.forEach((controller) => controller.abort());
      pending.clear();
      download.current?.abort();
      if (downloadUrl.current) URL.revokeObjectURL(downloadUrl.current);
    };
  }, []);

  const openNote = useCallback((note: Note) => {
    if (note.viewedAt || views.current.has(note.id)) return;
    setViewError('');
    const controller = new AbortController();
    views.current.set(note.id, controller);
    const record = () => applicationApi<{ viewedAt: string }>(`${path}/notes/${note.id}/viewed`, { method: 'POST', signal: controller.signal });
    void record().catch((error: unknown) => {
      if (controller.signal.aborted || (error instanceof ApplicationRequestError && error.status < 500 && error.status !== 429)) throw error;
      return record();
    }).then(({ viewedAt }) => {
      if (!controller.signal.aborted) setNotes((items) => items?.map((item) => item.id === note.id ? { ...item, viewedAt } : item));
    }).catch(() => {
      if (!controller.signal.aborted) setViewError('Viewing status could not be saved. Open the note again to retry.');
    }).finally(() => views.current.delete(note.id));
  }, [path]);

  async function downloadClip(note: Note) {
    if (download.current) return;
    if (downloadUrl.current) { URL.revokeObjectURL(downloadUrl.current); downloadUrl.current = ''; }
    const controller = new AbortController();
    download.current = controller;
    setClip({ id: note.id, progress: 0 });
    try {
      const { clipFilename, prepareNoteClip } = await import('../playback/note-clip');
      const prepared = await prepareNoteClip(() => applicationApi<NoteClipGrant>(`${path}/notes/${note.id}/clip`,
        { method: 'POST', signal: controller.signal }), controller.signal, (fraction) => {
        if (controller.signal.aborted) return;
        const progress = Math.round(fraction * 100);
        setClip((current) => current?.progress === progress ? current : { id: note.id, progress });
      });
      controller.signal.throwIfAborted();
      const url = URL.createObjectURL(prepared.blob);
      downloadUrl.current = url;
      setClip({ id: note.id, progress: 100, ready: { url, filename: clipFilename(match.opponent, note.startMs),
        lead: prepared.lead, duration: prepared.duration } });
    } catch (cause) {
      if (!controller.signal.aborted) setClip({ id: note.id, progress: 0,
        error: cause instanceof Error ? cause.message : 'The clip could not be prepared. Try again.' });
    } finally { download.current = null; }
  }

  function clipAction(note: Note) {
    return <button className="lab-button self-start" aria-label={`Download clip for ${note.text}`} disabled={clip?.id === note.id && !clip.error && !clip.ready}
      onClick={() => void downloadClip(note)}>Download clip</button>;
  }

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      const items: Note[] = [];
      let after: string | null = null;
      do {
        const page: Page<Note> = await applicationApi(`${path}/notes${after ? `?after=${encodeURIComponent(after)}` : ''}`, { signal: controller.signal });
        items.push(...page.items);
        after = page.next;
      } while (after && !controller.signal.aborted);
      if (!controller.signal.aborted) setNotes(items);
    }
    void load().catch((cause: Error) => { if (!controller.signal.aborted) setError(cause.message); });
    return () => controller.abort();
  }, [path, revision]);

  return <div className="space-y-4">
    <nav className="flex flex-wrap gap-2" aria-label="Match playback mode">
      <button className="lab-button" aria-pressed={mode === 'full'} disabled={!recordings.length} onClick={() => setMode('full')}>Watch match</button>
      <button className="lab-button" aria-pressed={mode === 'highlights'} disabled={!ordered.length} onClick={() => setMode('highlights')}>Watch my highlights</button>
    </nav>
    {ordered.length > 0 && <FilterDisclosure active={Number(filter !== 'all')} label="Note filters"><label className="lab-label w-fit">Viewing status<select className="lab-input" value={filter}
      onChange={(event) => setFilter(event.target.value)}><option value="all">All notes</option><option value="unviewed">Unviewed</option>
      <option value="viewed">Viewed</option></select></label></FilterDisclosure>}
    {viewError && <p className="lab-error" role="status">{viewError}</p>}
    {clip && <div className="lab-panel space-y-2" aria-label="Note clip download">
      {clip.error ? <p className="lab-error" role="alert">{clip.error}</p> : clip.ready ? <>
        <p role="status">Clip ready · {clip.ready.duration.toFixed(1)} seconds.
          {clip.ready.lead >= 0.05 && ` Starts ${clip.ready.lead.toFixed(2)} seconds early at a video keyframe.`}</p>
        <a className="lab-button" href={clip.ready.url} download={clip.ready.filename}>Save MP4</a>
      </> : <>
        <p role="status">Preparing clip… {clip.progress}%</p>
        <progress aria-label="Clip preparation progress" max={100} value={clip.progress} />
        <button className="lab-button" onClick={() => { download.current?.abort(); setClip(undefined); }}>Cancel preparation</button>
      </>}
    </div>}
    {!recordings.length && <p>There are no videos available for this match.</p>}
    {error ? <div role="alert" className="space-y-2">
      <p className="lab-error">{error}</p>
      <button className="lab-button" onClick={() => { setError(''); setRevision((value) => value + 1); }}>Retry notes</button>
    </div> : !notes && <p role="status">Loading your notes…</p>}
    {recordings.length > 0 && (mode === 'full' || notes) && <VideoPlayer key={mode} path={path} recordings={recordings}
      notes={ordered} visibleNotes={visibleNotes} noteFilter={filter} onNoteOpened={openNote} clipAction={clipAction}
      mode={mode} initialHighlight={mode === 'highlights' ? ordered[0] : undefined}
      autoPlayRecording={requestedMode === 'full'} initialRecording={mode === 'full' ? recordings[0]?.id : undefined} />}
  </div>;
}
