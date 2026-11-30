import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { maxRecordingChanges, parseTimestamp, timestamp } from '../../../shared/contracts/matches';
import type { MatchDetail, Note, NoteRecipient, NoteRecordingResult, NoteViewingSummary, Page, Player } from '../../../shared/contracts/matches';
import { applicationApi } from '../application/api';
import { FilterDisclosure } from '../application/FilterDisclosure';
import { send } from './api';
import { CsvPanel } from './CsvPanel';
import { NoteReview } from './NoteReview';

export function AnalysisPanel({ path, match, staff, refresh }: {
  path: string; match: MatchDetail; staff: boolean; refresh: () => void;
}) {
  const base = `${path}/notes`;
  const recordings = match.recordings.filter((item) => item.status !== 'deleting');
  const [players, setPlayers] = useState<Player[]>([]);
  const [summary, setSummary] = useState<NoteViewingSummary[]>();
  const [summaryOpen, setSummaryOpen] = useState(false);
  const [playerQuery, setPlayerQuery] = useState('');
  const [playerFilter, setPlayerFilter] = useState('');
  const [viewing, setViewing] = useState('');
  const [preview, setPreview] = useState<Note>();
  const [page, setPage] = useState<Page<Note>>();
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [filter, setFilter] = useState('');
  const [revision, setRevision] = useState(0);
  const [editing, setEditing] = useState<Note | 'new'>();
  const [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState(new Set<string>());
  const [conflicts, setConflicts] = useState<Extract<NoteRecordingResult, { conflicts: unknown }>>();
  const visible = page?.items ?? [];
  const chosen = visible.filter((note) => selected.has(note.id));
  const selectAll = useRef<HTMLInputElement>(null);
  const allSelected = !!visible.length && chosen.length === visible.length;

  useEffect(() => {
    if (selectAll.current) selectAll.current.indeterminate = chosen.length > 0 && !allSelected;
  }, [chosen.length, allSelected]);

  const targets = recordings.filter((item) => item.status === 'ready');

  useEffect(() => {
    if (!staff) return;
    const controller = new AbortController();
    void applicationApi<Player[]>(`${path}/players`, { signal: controller.signal }).then((value) => {
      if (!controller.signal.aborted) setPlayers(value);
    })
      .catch((cause: Error) => { if (!controller.signal.aborted) setError(cause.message); });
    return () => controller.abort();
  }, [path, staff]);

  useEffect(() => {
    const controller = new AbortController();
    void applicationApi<Page<Note>>(`${base}?${filter}`, { signal: controller.signal }).then((value) => {
      if (!controller.signal.aborted) setPage(value);
    })
      .catch((cause: Error) => { if (!controller.signal.aborted) setError(cause.message); });
    return () => controller.abort();
  }, [base, filter, revision]);

  useEffect(() => {
    if (!staff || !summaryOpen) return;
    const controller = new AbortController();
    void applicationApi<NoteViewingSummary[]>(`${base}/viewing-summary`, { signal: controller.signal })
      .then((value) => { if (!controller.signal.aborted) setSummary(value); })
      .catch((cause: Error) => { if (!controller.signal.aborted) setError(cause.message); });
    return () => controller.abort();
  }, [base, revision, staff, summaryOpen]);

  function saved(message: string) {
    setMessage(message);
    setRevision((value) => value + 1);
    refresh();
  }

  function filters(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const params = new URLSearchParams();
    for (const [name, value] of new FormData(event.currentTarget)) {
      if (typeof value === 'string' && value.trim()) params.set(name, value.trim());
    }
    const at = params.get('at');
    if (at && parseTimestamp(at) === null) { setError('Use HH:MM:SS or HH:MM:SS.mmm.'); return; }
    setError('');
    if (params.toString() !== filter) {
      setPage(undefined);
      clearSelection();
      setFilter(params.toString());
    }
  }

  function resetFilters() {
    setPlayerQuery(''); setPlayerFilter(''); setViewing('');
    setError(''); clearSelection();
    if (filter) { setFilter(''); setPage(undefined); }
  }

  function filterPlayer(id: string) {
    const params = new URLSearchParams(filter);
    params.set('player', id);
    params.delete('viewing');
    setPlayerFilter(id); setViewing(''); setPlayerQuery('');
    if (params.toString() !== filter) { setPage(undefined); clearSelection(); setFilter(params.toString()); }
  }

  async function publish(notes: string[] | null) {
    if (notes === null && !window.confirm('Publish all drafts for this match, including drafts outside the current filters?')) return;
    setBusy(true); setError('');
    try {
      const result = await send<{ published: number }>(`${base}/publish`, 'POST', notes === null ? { all: true, confirm: true } : { notes });
      clearSelection();
      saved(result.published ? `${result.published} note${result.published === 1 ? '' : 's'} published.` : 'These notes are already published.');
    } catch (cause) { setError((cause as Error).message); }
    finally { setBusy(false); }
  }

  async function next(after: string) {
    setBusy(true);
    try {
      const result = await applicationApi<Page<Note>>(`${base}?${filter}&after=${after}`);
      setPage((current) => ({ items: [...(current?.items ?? []), ...result.items], next: result.next }));
    } catch (cause) { setError((cause as Error).message); }
    finally { setBusy(false); }
  }

  function clearSelection() {
    setSelected(new Set());
    setConflicts(undefined);
  }

  function toggle(note: string) {
    setConflicts(undefined);
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(note)) next.delete(note);
      else next.add(note);
      return next;
    });
  }

  async function changeRecording(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const recording = new FormData(event.currentTarget).get('target');
    if (!recording || !chosen.length) return;
    setBusy(true);
    setError('');
    setMessage('');
    setConflicts(undefined);
    try {
      const result = await send<NoteRecordingResult>(`${base}/change-recording`, 'POST', {
        recording, notes: chosen.map((note) => note.id),
      });
      if ('conflicts' in result) setConflicts(result);
      else {
        clearSelection();
        setEditing(undefined);
        saved(result.moved ? `${result.moved} note${result.moved === 1 ? '' : 's'} moved.` : 'Selected notes are already on that recording.');
      }
    } catch (cause) { setError((cause as Error).message); }
    finally { setBusy(false); }
  }

  async function removeSelected() {
    const count = chosen.length;
    if (!count || !window.confirm(`Permanently delete ${count} selected note${count === 1 ? '' : 's'}?`)) return;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      await send(`${base}/delete-selected`, 'POST', { notes: chosen.map((note) => note.id), confirm: true });
      clearSelection();
      setPage((current) => current && { ...current, items: current.items.filter((note) => !selected.has(note.id)) });
      setEditing(undefined);
      saved(`${count} note${count === 1 ? '' : 's'} deleted.`);
    } catch (cause) { setError((cause as Error).message); }
    finally { setBusy(false); }
  }

  async function remove(note: Note) {
    if (!window.confirm('Permanently delete this analysis note?')) return;
    setBusy(true);
    setError('');
    try {
      await send(`${base}/${note.id}`, 'DELETE');
      setSelected((current) => new Set([...current].filter((id) => id !== note.id)));
      setConflicts(undefined);
      setEditing(undefined);
      saved('Note deleted.');
    }
    catch (cause) { setError((cause as Error).message); }
    finally { setBusy(false); }
  }

  return <section className="lab-panel space-y-4">
    <h2 className="text-xl font-semibold">Analysis notes</h2>
    {staff && <div className="flex flex-wrap gap-3">
      <button className="lab-button lab-primary" disabled={!recordings.length || busy} onClick={() => setEditing('new')}>Add note</button>
      <button className="lab-button" disabled={busy} onClick={() => void publish(null)}>Publish all drafts</button>
    </div>}
    {error && <p className="lab-error" role="alert">{error}</p>}
    {message && <p role="status">{message}</p>}
    {staff && editing && <NoteForm key={editing === 'new' ? 'new' : editing.id} path={base} players={players} recordings={recordings}
      note={editing === 'new' ? undefined : editing} close={() => setEditing(undefined)} saved={() => { setEditing(undefined); saved('Note saved.'); }} />}
    {staff && <details onToggle={(event) => setSummaryOpen(event.currentTarget.open)}>
      <summary className="lab-link cursor-pointer">Player viewing summary</summary>
      {summary ? <ul className="mt-2 flex flex-wrap gap-2">{summary.map((entry) => <li key={entry.id}>
        <button className="lab-button" onClick={() => filterPlayer(entry.id)}>{entry.name} — {entry.viewed}/{entry.total}</button>
      </li>)}</ul> : summaryOpen && <p role="status">Loading viewing summary…</p>}
    </details>}
    {preview && page && <NoteReview key={preview.id} path={path} initial={preview} page={page} filter={filter}
      recordings={targets} close={() => setPreview(undefined)} />}
    <FilterDisclosure active={new URLSearchParams(filter).size}><form onSubmit={filters} onReset={resetFilters} className="flex flex-wrap items-end gap-3">
      <label className="lab-label">Filter by video<select name="recording" className="lab-input">
        <option value="">All videos</option>{recordings.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}
      </select></label>
      {staff && <>
        <label className="lab-label">Search players<input className="lab-input" value={playerQuery} onChange={(event) => setPlayerQuery(event.target.value)} /></label>
        <label className="lab-label">Filter by player<select name="player" className="lab-input" value={playerFilter}
          onChange={(event) => { setPlayerFilter(event.target.value); setViewing(''); }}>
          <option value="">All players</option>{players.filter((player) => player.id === playerFilter
            || `${player.name} ${player.username ?? ''}`.toLowerCase().includes(playerQuery.trim().toLowerCase()))
            .map((player) => <option key={player.id} value={player.id}>{player.name}{player.username && ` (@${player.username})`}</option>)}
        </select></label>
        <label className="lab-label">Publication<select name="publication" className="lab-input">
          <option value="">All notes</option><option value="draft">Drafts</option><option value="published">Published</option>
        </select></label>
        <label className="lab-label">Viewing status<select name="viewing" className="lab-input" value={viewing} onChange={(event) => setViewing(event.target.value)}>
          <option value="">All viewing statuses</option>
          {playerFilter ? <><option value="viewed">Viewed</option><option value="unviewed">Not viewed</option></>
            : <><option value="none">None viewed</option><option value="partial">Partially viewed</option><option value="all">All viewed</option></>}
        </select></label>
        <label className="lab-label">Search note text<input name="q" className="lab-input" maxLength={120} /></label>
      </>}
      <label className="lab-label">At timestamp<input name="at" className="lab-input" placeholder="HH:MM:SS" maxLength={12} /></label>
      <button className="lab-button" disabled={busy}>Filter notes</button>
      <button type="reset" className="lab-button" disabled={busy}>Reset filters</button>
    </form></FilterDisclosure>
    {staff && !!visible.length && (match.status !== 'archived' || !!targets.length) && <div className="note-toolbar">
      <div className="flex flex-wrap items-center gap-2">
        <label className="note-check"><input ref={selectAll} type="checkbox" checked={allSelected}
          disabled={busy || visible.length > maxRecordingChanges}
          onChange={(event) => { if (event.target.checked) setSelected(new Set(visible.map((note) => note.id))); else clearSelection(); setConflicts(undefined); }}
        />Select all visible notes</label>
        <button className="lab-button" disabled={busy || !chosen.length} onClick={clearSelection}>Clear selection</button>
        {match.status !== 'archived' && !!chosen.length && <button className="lab-button note-danger" disabled={busy} onClick={() => void removeSelected()}>Delete selected notes</button>}
        {chosen.some((note) => note.publication === 'draft') && <button className="lab-button" disabled={busy}
          onClick={() => void publish(chosen.filter((note) => note.publication === 'draft').map(({ id }) => id))}>Publish selected drafts</button>}
        <span aria-live="polite">{chosen.length} selected</span>
      </div>
      {visible.length > maxRecordingChanges && <p>Select up to {maxRecordingChanges} notes or narrow the filters.</p>}
      {match.status !== 'archived' && !!chosen.length && <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => void changeRecording(event)}>
        <label className="lab-label">Target video<select className="lab-input" name="target" required defaultValue="" disabled={busy}
          onChange={() => setConflicts(undefined)}>
          <option value="">Choose an available video</option>
          {targets.map((item) => <option key={item.id} value={item.id}>{item.title} · {timestamp(item.durationMs)}</option>)}
        </select></label>
        <button className="lab-button lab-primary" disabled={busy || !targets.length}>Change video</button>
      </form>}
      {conflicts && <div role="alert" className="lab-error">
        <p>No notes moved. These notes end after the target duration ({timestamp(conflicts.durationMs)}).</p>
        <ul className="list-disc pl-5">{conflicts.conflicts.map(({ id, endMs }) =>
          <li key={id}>{visible.find((note) => note.id === id)?.text.slice(0, 100) ?? id} · ends {timestamp(endMs)}</li>)}</ul>
      </div>}
    </div>}
    {!page ? !error && <p role="status">Loading notes…</p> : page.items.length ? <ul className="space-y-2">
      {page.items.map((note) => <li key={note.id} className="note-card" data-selected={selected.has(note.id)}>
        {staff && (match.status !== 'archived' || !!targets.length) && <label className="note-check">
          <input type="checkbox" checked={selected.has(note.id)} onChange={() => toggle(note.id)}
            disabled={busy || (!selected.has(note.id) && chosen.length >= maxRecordingChanges)}
            aria-label={`Select note ${note.text.slice(0, 80)}`} />Select note
        </label>}
        <p className="font-semibold">{recordings.find((item) => item.id === note.recording)?.title ?? 'Recording'} · {timestamp(note.startMs)} – {timestamp(note.endMs)}</p>
        <p className="text-sm text-[#b9c7bc]">{note.audience === 'category' ? 'All players' : staff ? note.players.map((player) => player.name).join(', ') : 'Assigned to you'}</p>
        <p className="whitespace-pre-wrap">{note.text}</p>
        {staff && <>
          <p className="text-sm">{note.publication === 'draft' ? 'Draft' : 'Published'}
            {note.creator && ` · Created by ${note.creator}`}{note.publisher && ` · Published by ${note.publisher}`}</p>
          {note.viewing && <NoteViews path={`${base}/${note.id}/recipients`} viewing={note.viewing}
            personal={new URLSearchParams(filter).has('player')} revision={revision} />}
        </>}
        {staff && <div className="flex flex-wrap gap-2">
          {targets.some(({ id }) => id === note.recording) && <button className="lab-button" disabled={busy} onClick={() => setPreview(note)}>Preview note</button>}
          {note.publication === 'draft' && <button className="lab-button" disabled={busy} onClick={() => void publish([note.id])}>Publish draft</button>}
          <button className="lab-button" disabled={busy} onClick={() => setEditing(note)}>Edit note</button>
          <button className="lab-button note-danger" disabled={busy} onClick={() => void remove(note)}>Delete note</button>
        </div>}
      </li>)}
    </ul> : <p>No analysis notes match this view.</p>}
    {page?.next && <button className="lab-button" disabled={busy} onClick={() => void next(page.next!)}>More notes</button>}
    {staff && match.status !== 'archived' && <CsvPanel path={`${path}/csv`} recordings={recordings} imported={saved} />}
  </section>;
}

function NoteForm({ path, players, recordings, note, close, saved }: {
  path: string; players: Player[]; recordings: MatchDetail['recordings']; note: Note | undefined; close: () => void; saved: () => void;
}) {
  const [all, setAll] = useState(note?.audience === 'category' || !note);
  const [selected, setSelected] = useState(() => new Set(note?.players.map((player) => player.id)));
  const [search, setSearch] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const term = search.trim().toLowerCase();
  const options = players.filter((player) => selected.has(player.id) || `${player.name} ${player.username ?? ''}`.toLowerCase().includes(term));
  const departed = note?.players.filter((player) => selected.has(player.id) && !players.some((active) => active.id === player.id)) ?? [];

  function toggle(player: string) {
    setSelected((previous) => {
      const next = new Set(previous);
      if (next.has(player)) next.delete(player);
      else next.add(player);
      return next;
    });
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const submitter = (event.nativeEvent as SubmitEvent).submitter;
    const publication = submitter instanceof HTMLButtonElement && submitter.value === 'published' ? 'published' : 'draft';
    const startMs = parseTimestamp(String(data.get('start')).trim());
    const endMs = parseTimestamp(String(data.get('end')).trim());
    if (startMs === null || endMs === null || endMs <= startMs) { setError('End must be later than Start. Use HH:MM:SS or HH:MM:SS.mmm.'); return; }
    if (!all && !selected.size) { setError('Select at least one active player or choose the category-wide audience.'); return; }
    setBusy(true);
    setError('');
    try {
      await send(note ? `${path}/${note.id}` : path, note ? 'PATCH' : 'POST', {
        recording: data.get('recording'), startMs, endMs, audience: all ? 'category' : 'assigned',
        players: all ? [] : [...selected], text: String(data.get('text')).trim(), ...(!note && { publication }),
      });
      saved();
    } catch (cause) { setError((cause as Error).message); }
    finally { setBusy(false); }
  }

  return <form className="space-y-3 rounded-lg border border-white/20 p-4" onSubmit={(event) => void save(event)}>
    <h3 className="font-semibold">{note ? 'Edit analysis note' : 'New analysis note'}</h3>
    <label className="lab-label">Recording<select className="lab-input" name="recording" defaultValue={note?.recording} required>
      {recordings.filter((item) => !note || item.id === note.recording || item.status === 'ready')
        .map((item) => <option key={item.id} value={item.id}>{item.title} ({timestamp(item.durationMs)})</option>)}
    </select></label>
    <div className="flex flex-wrap gap-3">
      <label className="lab-label">Start<input className="lab-input" name="start" placeholder="HH:MM:SS" defaultValue={note && timestamp(note.startMs)} maxLength={12} required /></label>
      <label className="lab-label">End<input className="lab-input" name="end" placeholder="HH:MM:SS" defaultValue={note && timestamp(note.endMs)} maxLength={12} required /></label>
    </div>
    <label className="flex items-center gap-2"><input type="checkbox" checked={all} onChange={(event) => setAll(event.target.checked)} />All players in this category</label>
    {!all && <fieldset className="space-y-2">
      <legend className="font-semibold">Assigned players</legend>
      <FilterDisclosure label="Player search" active={Number(!!term)}>
        <label className="lab-label">Search players<input className="lab-input" value={search} onChange={(event) => setSearch(event.target.value)} /></label>
      </FilterDisclosure>
      <div className="max-h-48 space-y-2 overflow-auto">
        {!options.length && !departed.length && <p>No matching players.</p>}
        {options.map((player) => <label key={player.id} className="flex items-center gap-2">
          <input type="checkbox" checked={selected.has(player.id)} onChange={() => toggle(player.id)} />{player.name}{player.username && ` (@${player.username})`}
        </label>)}
        {departed.map((player) => <label key={player.id} className="flex items-center gap-2">
          <input type="checkbox" checked onChange={() => toggle(player.id)} />{player.name} (previously assigned, inactive in this category)
        </label>)}
      </div>
    </fieldset>}
    <label className="lab-label">Feedback<textarea className="lab-input" name="text" maxLength={4000} rows={4} defaultValue={note?.text} required /></label>
    <div className="flex gap-2"><button className="lab-button lab-primary" disabled={busy}>{busy ? 'Saving…' : note ? 'Save changes' : 'Save as draft'}</button>
      {!note && <button className="lab-button" value="published" disabled={busy}>Publish</button>}
      <button className="lab-button" type="button" disabled={busy} onClick={close}>Cancel</button></div>
    {error && <p className="lab-error" role="alert">{error}</p>}
  </form>;
}

function NoteViews({ path, viewing, personal, revision }: {
  path: string; viewing: NonNullable<Note['viewing']>; personal: boolean; revision: number;
}) {
  const [open, setOpen] = useState(false);
  const [recipients, setRecipients] = useState<NoteRecipient[]>();
  const [error, setError] = useState('');
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    void applicationApi<NoteRecipient[]>(path, { signal: controller.signal })
      .then((value) => { if (!controller.signal.aborted) setRecipients(value); })
      .catch((cause: Error) => { if (!controller.signal.aborted) setError(cause.message); });
    return () => controller.abort();
  }, [path, open, revision]);
  const label = personal || viewing.total === 1
    ? (personal ? viewing.personal : viewing.viewed === 1) ? 'Viewed' : personal && viewing.personal === null ? 'No longer eligible' : 'Not viewed'
    : `${viewing.viewed}/${viewing.total} viewed`;
  return <details onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary className="lab-link cursor-pointer text-sm">{label}</summary>
    {error ? <p role="alert">{error}</p> : recipients ? <ul className="pl-3 text-sm">
      {recipients.map((item) => <li key={item.id}>{item.name} · {item.viewedAt ? 'Viewed' : 'Not viewed'}</li>)}
      {!recipients.length && <li>No eligible recipients.</li>}
    </ul> : open && <p>Loading recipients…</p>}
  </details>;
}
