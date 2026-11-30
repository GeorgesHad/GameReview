import { useState } from 'react';
import type { FormEvent } from 'react';
import { timestamp } from '../../../shared/contracts/matches';
import type { Player } from '../../../shared/contracts/matches';
import { FilterDisclosure } from '../application/FilterDisclosure';
import type { Annotation, Bookmark, StudioSession } from './model';

export function AnnotationList({ session, players, jump, edit, remove }: {
  session: StudioSession; players: Player[]; jump: (recording: string, at: number, end?: number) => void;
  edit: (note: Annotation) => void; remove: (note: Annotation) => void;
}) {
  const [recording, filterRecording] = useState('');
  const [recipient, filterRecipient] = useState('');
  const recordings = new Map(session.recordings.map((item, index) => [item.id, { name: item.name, order: index }]));
  const roster = new Map(players.map(({ id, name }) => [id, name]));
  const states = new Map(session.batches.flatMap((batch) => batch.noteIds.map((id) => [id, batch.status] as const)));
  const notes = session.annotations.filter((note) => (!recording || note.recording === recording) &&
    (!recipient || note.recipients === 'ALL' || note.recipients.includes(recipient))).sort((a, b) =>
    (recordings.get(a.recording)?.order ?? 0) - (recordings.get(b.recording)?.order ?? 0) || a.startMs - b.startMs || a.id.localeCompare(b.id));

  return <section aria-labelledby="studio-notes" className="space-y-3">
    <h3 id="studio-notes" className="text-lg font-semibold">Annotations <span className="text-sm font-normal">({session.annotations.length})</span></h3>
    {!!session.annotations.length && <FilterDisclosure label="Annotation filters" active={Number(!!recording) + Number(!!recipient)}><div className="grid grid-cols-2 gap-2">
      <label className="lab-label">Filter by recording<select className="lab-input min-w-0" value={recording} onChange={(event) => filterRecording(event.currentTarget.value)}>
        <option value="">All recordings</option>
        {session.recordings.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
      </select></label>
      <label className="lab-label">Filter by player<select className="lab-input min-w-0" value={recipient} onChange={(event) => filterRecipient(event.currentTarget.value)}>
        <option value="">All players</option>
        {players.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
      </select></label>
    </div></FilterDisclosure>}
    {notes.length ? <ul className="space-y-2">
      {notes.map((note) => {
        const status = states.get(note.id);
        return <li key={note.id} className="note-card">
          <p className="text-sm font-semibold">{recordings.get(note.recording)?.name} · {timestamp(note.startMs)}–{timestamp(note.endMs)}</p>
          <p className="text-xs text-[#b9c7bc]">{note.recipients === 'ALL' ? 'Entire team' : note.recipients.map((id) => roster.get(id) ?? 'Unavailable player').join(', ')}
            {' · '}{status === 'confirmed' ? 'Submitted' : status === 'uncertain' ? 'Submission unconfirmed' : status === 'ready' ? 'Queued for submission' : status === 'rejected' ? 'Submission rejected' : 'Local'}</p>
          <p className="whitespace-pre-wrap text-sm">{note.text}</p>
          <div className="flex flex-wrap gap-x-3 gap-y-2 text-sm">
            <button type="button" className="lab-link" onClick={() => jump(note.recording, note.startMs)}>Jump</button>
            <button type="button" className="lab-link" onClick={() => jump(note.recording, note.startMs, note.endMs)}>Play segment</button>
            <button type="button" className="lab-link" onClick={() => edit(note)}>Edit annotation</button>
            <button type="button" className="lab-link" onClick={() => remove(note)}>Delete annotation</button>
          </div>
        </li>;
      })}
    </ul> : <p className="text-sm text-[#b9c7bc]">{session.annotations.length ? 'No annotations match these filters.' : 'Captured feedback appears here.'}</p>}
  </section>;
}

export function BookmarkList({ bookmarks, session, jump, convert, update, remove }: {
  bookmarks: Bookmark[]; session: StudioSession; jump: (recording: string, at: number) => void;
  convert: (bookmark: Bookmark) => void; update: (id: string, text: string) => Promise<void>; remove: (bookmark: Bookmark) => void;
}) {
  const [edit, setEdit] = useState<string>();
  const [error, setError] = useState('');
  const recordings = new Map(session.recordings.map(({ id, name }) => [id, name]));
  async function save(event: FormEvent<HTMLFormElement>, id: string) {
    event.preventDefault();
    setError('');
    try { await update(id, String(new FormData(event.currentTarget).get('description')).trim()); setEdit(undefined); }
    catch (cause) { setError((cause as Error).message); }
  }

  return <section aria-labelledby="studio-bookmarks" className="space-y-3">
    <h3 id="studio-bookmarks" className="text-lg font-semibold">Private bookmarks <span className="text-sm font-normal">({bookmarks.length})</span></h3>
    {error && <p role="alert" className="lab-error">{error}</p>}
    {!bookmarks.length && <p className="text-sm text-[#b9c7bc]">Press <kbd>B</kbd> to mark a moment while the video plays.</p>}
    <ul className="space-y-2">
      {bookmarks.map((item) => <li key={item.id} className="note-card">
        <p className="text-sm font-semibold">{recordings.get(item.recording)} · {timestamp(item.at)}</p>
        {item.text && <p className="whitespace-pre-wrap text-sm">{item.text}</p>}
        {edit === item.id ? <form className="space-y-2" onSubmit={(event) => void save(event, item.id)}>
          <label className="lab-label">Bookmark description<input className="lab-input" name="description" defaultValue={item.text} maxLength={500} /></label>
          <div className="flex gap-2">
            <button type="submit" className="lab-button">Save description</button>
            <button type="button" className="lab-button" onClick={() => setEdit(undefined)}>Cancel</button>
          </div>
        </form> : <div className="flex flex-wrap gap-x-3 gap-y-2 text-sm">
          <button type="button" className="lab-link" onClick={() => jump(item.recording, item.at)}>Jump</button>
          <button type="button" className="lab-link" onClick={() => setEdit(item.id)}>Edit description</button>
          <button type="button" className="lab-link" onClick={() => convert(item)}>Create annotation</button>
          <button type="button" className="lab-link" onClick={() => remove(item)}>Delete bookmark</button>
        </div>}
      </li>)}
    </ul>
  </section>;
}
