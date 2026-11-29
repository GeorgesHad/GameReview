import { useEffect, useMemo, useState } from 'react';
import type { MatchDetail, Note, Page } from '../../../shared/contracts/matches';
import { applicationApi } from '../application/api';
import { VideoPlayer } from '../playback/VideoPlayer';

export function PlayerReview({ path, match }: { path: string; match: MatchDetail }) {
  const [mode, setMode] = useState<'full' | 'highlights'>('highlights');
  const [notes, setNotes] = useState<Note[]>();
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const recordings = useMemo(() => match.recordings.filter((item) => item.status === 'ready').sort((a, b) => a.order - b.order), [match.recordings]);
  const ordered = useMemo(() => {
    const order = new Map(recordings.map((recording, index) => [recording.id, index]));
    return (notes ?? []).filter((note) => order.has(note.recording)).sort((a, b) =>
      order.get(a.recording)! - order.get(b.recording)! || a.startMs - b.startMs || a.id.localeCompare(b.id));
  }, [recordings, notes]);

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
      <button className="lab-button" aria-pressed={mode === 'highlights'} onClick={() => setMode('highlights')}>Watch my highlights</button>
    </nav>
    {!recordings.length && <p>There are no videos available for this match.</p>}
    {error ? <div role="alert" className="space-y-2">
      <p className="lab-error">{error}</p>
      <button className="lab-button" onClick={() => { setError(''); setRevision((value) => value + 1); }}>Retry notes</button>
    </div> : !notes && <p role="status">Loading your notes…</p>}
    {recordings.length > 0 && (mode === 'full' || notes) && <VideoPlayer key={mode} path={path} recordings={recordings}
      notes={ordered} mode={mode} initialRecording={mode === 'full' ? recordings[0]?.id : undefined} />}
  </div>;
}
