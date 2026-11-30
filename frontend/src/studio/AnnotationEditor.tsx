import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { maxImportRecipients, maxNoteLength, parseTimestamp, timestamp } from '../../../shared/contracts/matches';
import type { Player } from '../../../shared/contracts/matches';
import type { Capture, Recipients, StudioRecording } from './model';

export function AnnotationEditor({ draft, players, recording, attached, change, save, dismiss, preview, position }: {
  draft: Capture; players: Player[]; recording: StudioRecording; attached: boolean; change: (draft: Capture) => void;
  save: () => Promise<void>; dismiss: () => Promise<void>;
  preview: (start: number, end?: number) => void; position: () => number | undefined;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const details = useRef<HTMLTextAreaElement>(null);
  const finishing = useRef(false);
  const [selecting, setSelecting] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [discard, setDiscard] = useState(false);
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  useEffect(() => { if (!selecting) details.current?.focus(); }, [selecting]);

  const patch = (values: Partial<Capture>) => { setError(''); change({ ...draft, ...values }); };
  async function finish(action: () => Promise<void>) {
    if (finishing.current) return;
    finishing.current = true;
    setBusy(true); setError('');
    try { await action(); }
    catch (cause) { finishing.current = false; setError((cause as Error).message); setBusy(false); }
  }
  function cancel() {
    if (busy) return;
    if (discard) { setDiscard(false); if (!selecting) requestAnimationFrame(() => details.current?.focus()); }
    else if (draft.text.trim()) setDiscard(true);
    else void finish(dismiss);
  }
  function playSegment() {
    const start = parseTimestamp(draft.start.trim()), end = parseTimestamp(draft.end.trim());
    if (start === null || end === null || end <= start || end > recording.durationMs) {
      setError('Enter a valid start and end within the recording before previewing.');
      return;
    }
    preview(start, end);
  }
  function setBoundary(boundary: 'start' | 'end') {
    const at = position();
    if (at === undefined) { setError('Preview this recording before taking a timestamp from the player.'); return; }
    patch({ [boundary]: timestamp(at) });
  }

  return <dialog ref={dialog} className="studio-dialog lab-panel max-h-[90dvh] overflow-y-auto text-[#f0f5e8]"
    aria-labelledby="studio-annotation-title" onCancel={(event) => { event.preventDefault(); cancel(); }}
    onKeyDown={(event) => {
      if (event.key === 'Escape') { event.preventDefault(); if (!event.repeat) cancel(); }
      if (!event.nativeEvent.isComposing && !event.repeat && event.key === 'Enter' && event.ctrlKey && !selecting && !busy && !discard) {
        event.preventDefault(); void finish(save);
      }
    }}>
    <h3 className="mb-3 text-lg font-semibold" id="studio-annotation-title">{selecting ? 'Choose recipients' : draft.id ? 'Edit annotation' : 'Annotation details'}</h3>
    {discard ? <div className="space-y-3">
      <p>Discard the feedback in this editor?</p>
      <div className="flex gap-2">
        <button type="button" className="lab-button lab-primary" onClick={() => { setDiscard(false); if (!selecting) requestAnimationFrame(() => details.current?.focus()); }}>Keep editing</button>
        <button type="button" className="lab-button note-danger" disabled={busy} onClick={() => void finish(dismiss)}>Discard changes</button>
      </div>
    </div> : selecting ? <RecipientsPicker players={players} selected={draft.recipients} change={(recipients) => patch({ recipients })}
      confirm={() => { setError(''); setSelecting(false); }} cancel={cancel} /> : <form className="space-y-3" onSubmit={(event) => { event.preventDefault(); if (!busy) void finish(save); }}>
      <p className="break-words text-sm text-[#b9c7bc]">{recording.name}</p>
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-sm">{draft.recipients === 'ALL' ? 'Entire team' : draft.recipients.map((id) => players.find((player) => player.id === id)?.name ?? 'Unavailable player').join(', ')}</p>
        <button type="button" className="lab-button" onClick={() => setSelecting(true)} disabled={busy}>Change recipients</button>
      </div>
      <div className="grid grid-cols-2 gap-2">
        {(['start', 'end'] as const).map((boundary) => <div key={boundary} className="space-y-1">
          <label className="lab-label">{boundary === 'start' ? 'Start' : 'End'}
            <input className="lab-input min-w-0" value={draft[boundary]} maxLength={12} onChange={(event) => patch({ [boundary]: event.currentTarget.value })} />
          </label>
          <button type="button" className="lab-button" disabled={!attached || busy} onClick={() => setBoundary(boundary)}>Set {boundary} to current</button>
        </div>)}
      </div>
      <div className="flex flex-wrap gap-2">
        <button type="button" className="lab-button" disabled={!attached || busy} onClick={playSegment}>Preview segment</button>
        <button type="button" className="lab-button" disabled={!attached || busy} onClick={() => { const at = position(); if (at !== undefined) preview(at); }}>Pause preview</button>
      </div>
      <label className="lab-label">Feedback
        <textarea ref={details} className="lab-input" value={draft.text} rows={4} maxLength={maxNoteLength * 2}
          onChange={(event) => patch({ text: event.currentTarget.value })} />
      </label>
      <div className="flex flex-wrap gap-2">
        <button type="submit" className="lab-button lab-primary" disabled={busy}>{busy ? 'Saving…' : 'Save and resume'} <kbd className="ml-1 text-xs">Ctrl ↵</kbd></button>
        <button type="button" className="lab-button" disabled={busy} onClick={cancel}>Cancel</button>
      </div>
    </form>}
    {error && <p className="lab-error mt-2" role="alert">{error}</p>}
  </dialog>;
}

const all = 'ALL';

function RecipientsPicker({ players, selected, change, confirm, cancel }: {
  players: Player[]; selected: Recipients; change: (recipients: Recipients) => void;
  confirm: () => void; cancel: () => void;
}) {
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [q, setQuery] = useState('');
  const [active, setActive] = useState(selected === all ? all : selected[0] ?? players[0]?.id ?? all);
  const [replace, setReplace] = useState(selected === all || selected.length < 2);
  const [navigated, setNavigated] = useState(false);
  const term = q.trim().toLocaleLowerCase();
  const filtered = players.filter((player) => `${player.name} ${player.username ?? ''}`.toLocaleLowerCase().includes(term));
  const entries = [{ id: all, name: 'Entire team', username: null }, ...filtered];
  const hasSelection = selected === all || selected.length > 0;
  const current = entries.some(({ id }) => id === active) ? active : filtered[0]?.id ?? all;
  const proposed = replace && navigated ? current : undefined;

  useEffect(() => { search.current?.focus(); }, []);

  function select(value: string) {
    const recipients = selected === all ? [] : selected;
    setReplace(false);
    setActive(value);
    if (value === all) change(selected === all ? [] : all);
    else if (recipients.includes(value)) change(recipients.filter((id) => id !== value));
    else if (recipients.length < maxImportRecipients) change([...recipients, value]);
  }

  function continueSelection(candidate = proposed) {
    if (candidate) change(candidate === all ? all : [candidate]);
    if (candidate || hasSelection) confirm();
  }

  function keyboard(event: KeyboardEvent<HTMLDivElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const next = entries[Math.min(entries.length - 1, Math.max(0, entries.findIndex(({ id }) => id === current) + (event.key === 'ArrowDown' ? 1 : -1)))]!;
      setActive(next.id);
      setNavigated(true);
      const option = list.current?.querySelector<HTMLElement>(`[data-player="${next.id}"]`);
      option?.focus();
      option?.scrollIntoView({ block: 'nearest' });
    } else if (event.key === ' ' && (event.target !== search.current || q === '')) {
      if (event.target instanceof HTMLButtonElement && !event.target.dataset.player) return;
      event.preventDefault();
      if (!event.repeat) select(current);
    } else if (event.key === 'Enter' && (event.target === search.current || (event.target as HTMLElement).dataset.player)) {
      event.preventDefault();
      if (!event.repeat) continueSelection(replace && term && event.target === search.current && filtered.length === 1 ? filtered[0]?.id : proposed);
    }
  }

  return <div onKeyDown={keyboard} className="space-y-2">
    <label className="lab-label">Search players
      <input type="search" ref={search} className="lab-input" value={q} onChange={(event) => { setQuery(event.currentTarget.value); setNavigated(false); }} />
    </label>
    <div ref={list} role="listbox" aria-label="Category players" aria-multiselectable="true" className="max-h-56 space-y-1 overflow-y-auto">
      {entries.map(({ id, name, username }) => {
        const checked = selected === all ? id === all : selected.includes(id);
        return <button type="button" key={id} data-player={id} role="option" tabIndex={id === current ? 0 : -1} aria-selected={checked}
          className={`block w-full rounded-md px-2 py-1.5 text-left text-sm focus-visible:outline-2 focus-visible:outline-[#c3f27d] ${checked ? 'bg-[#c3f27d]/20 text-[#daf3bc]' : 'hover:bg-white/10'}`}
          onFocus={() => setActive(id)} onClick={() => select(id)}>
          <span aria-hidden="true" className="mr-2 inline-block w-3">{checked ? '✓' : ''}</span>{name}{username && <span className="ml-2 text-[#b9c7bc]">@{username}</span>}
        </button>;
      })}
    </div>
    {!filtered.length && <p className="text-sm">No matching players.</p>}
    <p className="text-xs text-[#b9c7bc]">{selected === all ? 'Entire team' : `${selected.length}/${maxImportRecipients} players`} · ↑ ↓ Navigate · Space Toggle · ↵ Confirm</p>
    <div className="flex gap-2">
      <button type="button" className="lab-button lab-primary" disabled={!hasSelection && !proposed} onClick={() => continueSelection()}>Continue</button>
      <button type="button" className="lab-button" onClick={cancel}>Cancel</button>
    </div>
  </div>;
}
