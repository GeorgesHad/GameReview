import { useLayoutEffect, useRef, useState } from 'react';
import { timestamp } from '../../../shared/contracts/matches';
import type { MatchRecording, Note, Page } from '../../../shared/contracts/matches';
import { applicationApi } from '../application/api';
import { VideoPlayer } from '../playback/VideoPlayer';

export function NoteReview({ path, initial, page, filter, recordings, close }: {
  path: string; initial: Note; page: Page<Note>; filter: string; recordings: MatchRecording[]; close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const pending = useRef<AbortController | null>(null);
  const publication = initial.publication ?? 'published';
  const eligible = (note: Note) => (note.publication ?? 'published') === publication && recordings.some(({ id }) => id === note.recording);
  const [queue, setQueue] = useState(() => ({ items: page.items.filter(eligible), next: page.next }));
  const [index, setIndex] = useState(() => queue.items.findIndex(({ id }) => id === initial.id));
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const note = queue.items[index] ?? initial;
  const draft = publication === 'draft';

  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => { pending.current?.abort(); element.close(); };
  }, []);

  async function nextNote() {
    if (index < queue.items.length - 1) { setError(''); setIndex(index + 1); return; }
    if (!queue.next || pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setLoading(true);
    setError('');
    let cursor: string | null = queue.next;
    const query = new URLSearchParams(filter);
    query.set('publication', publication);
    try {
      while (cursor) {
        query.set('after', cursor);
        const result: Page<Note> = await applicationApi(`${path}/notes?${query}`, { signal: controller.signal });
        if (controller.signal.aborted) return;
        const items = result.items.filter(eligible);
        setQueue((current) => ({ items: [...current.items, ...items], next: result.next }));
        if (items.length) { setIndex(index + 1); return; }
        cursor = result.next;
      }
    } catch (cause) {
      if (!controller.signal.aborted) setError((cause as Error).message);
    } finally {
      if (!controller.signal.aborted) { pending.current = null; setLoading(false); }
    }
  }

  return <dialog ref={dialog} aria-labelledby="note-review-title" className="note-review lab-panel text-[#f0f5e8]"
    onCancel={(event) => {
      event.preventDefault();
      if (!document.fullscreenElement) close();
    }}
    onKeyDown={(event) => {
      if (event.key === 'Escape' && event.currentTarget.querySelector('.video-expanded')) event.preventDefault();
    }}>
    <header className="sticky top-0 z-10 flex flex-wrap items-center justify-between gap-2 bg-[#11241e] p-3 sm:p-4">
      <h3 id="note-review-title" className="text-lg font-semibold">Review {draft ? 'draft notes' : 'published notes'}</h3>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="lab-button" disabled={loading || index <= 0} onClick={() => { setError(''); setIndex(index - 1); }}>Previous note</button>
        <button type="button" className="lab-button lab-primary" disabled={loading || (index >= queue.items.length - 1 && !queue.next)}
          onClick={() => void nextNote()}>{loading ? 'Loading notes…' : 'Next note'}</button>
        <button type="button" className="lab-button" onClick={close}>Close preview</button>
      </div>
    </header>
    {error && <p role="alert" className="lab-error px-3 pb-2">{error}</p>}
    <div className="grid items-start gap-3 px-3 pb-3 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)] sm:px-4 sm:pb-4">
      <VideoPlayer path={path} recordings={recordings} mode="preview" previewNote={note} />
      <aside className="note-card min-w-0" aria-label="Note feedback">
        <div role="status" className="text-sm text-[#b9c7bc]">
          <p>{draft ? 'Draft' : 'Published'} note {index + 1}{!queue.next && ` of ${queue.items.length}`}</p>
          <p>{recordings.find(({ id }) => id === note.recording)?.title} · {timestamp(note.startMs)} – {timestamp(note.endMs)}</p>
        </div>
        <p className="text-sm">{note.audience === 'category' ? 'All players' : note.players.map(({ name }) => name).join(', ')}</p>
        <p className="whitespace-pre-wrap">{note.text}</p>
      </aside>
    </div>
  </dialog>;
}
