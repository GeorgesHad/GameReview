import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { timestamp } from '../../../shared/contracts/matches';
import type { Player } from '../../../shared/contracts/matches';
import { AnnotationEditor } from './AnnotationEditor';
import { csvFilename, studioCsv } from './csv';
import { inspectRecording, matchesFile, recordingReference } from './media';
import { buildAnnotation, captureAt, eligibleSelection, newSession, openBatches, orderPlayers, presets, remember } from './model';
import type { Annotation, Bookmark, Capture, SelectionMemory, StudioRecording, StudioSession } from './model';
import { studioScope } from './storage';
import { StudioVideo } from './StudioVideo';
import type { Cue, StudioTransport } from './StudioVideo';
import { AnnotationList, BookmarkList } from './StudioLists';
import { Submission } from './Submission';
import { useStudioShortcuts } from './shortcuts';
import { useStudio } from './useStudio';

type Save = ReturnType<typeof useStudio>['save'];

export default function AnalysisStudio({ user, team, category }: { user: string; team: string; category: string }) {
  const path = `/teams/${team}/categories/${category}`;
  const scope = studioScope(user, team, category);
  const { sessions, players, memory, error, save, remove, retry } = useStudio(scope, path);
  const [selected, setSelected] = useState('');
  const [failure, setFailure] = useState('');
  const [busy, setBusy] = useState(false);
  const current = sessions?.find(({ id }) => id === selected);
  const sessionsSorted = [...(sessions ?? [])].sort((a, b) => b.updatedAt - a.updatedAt);

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const name = String(new FormData(form).get('session-name')).trim();
    if (!name || busy) return;
    setFailure(''); setBusy(true);
    const session = newSession(name);
    try {
      await save(session.id, () => session, { initial: session });
      form.reset();
      setSelected(session.id);
    } catch (cause) { setFailure((cause as Error).message); }
    finally { setBusy(false); }
  }

  async function deleteSession(session: StudioSession) {
    if (openBatches(session).some(({ status }) => status === 'uncertain')) {
      setFailure('Resolve the unconfirmed submission in this session before deleting it.'); return;
    }
    if (!window.confirm(`Delete the local session “${session.name}”, its annotations, and its private bookmarks?`)) return;
    setFailure(''); setBusy(true);
    try { await remove(session.id); setSelected(''); }
    catch (cause) { setFailure((cause as Error).message); }
    finally { setBusy(false); }
  }

  return <section className="space-y-4" aria-labelledby="studio-title">
    <div className="space-y-2">
      <h2 id="studio-title" className="text-2xl font-semibold">Analysis Studio</h2>
      <p className="text-sm text-[#b9c7bc]">Sessions are stored in this browser on this device. Keep the original video files so you can reopen them.</p>
    </div>
    {(failure || error) && <p className="lab-error" role="alert">{failure || error}</p>}
    {error && <button type="button" className="lab-button" onClick={retry}>Retry opening Studio</button>}
    {!sessions && !error && <p role="status">Opening category roster and local sessions…</p>}
    {sessions && <div className="lab-panel flex flex-wrap items-end gap-3 p-3">
      <label className="lab-label">Saved session
        <select className="lab-input max-w-full" value={selected} onChange={(event) => { setSelected(event.currentTarget.value); setFailure(''); }}>
          <option value="">Choose a session</option>
          {sessionsSorted.map((session) => <option key={session.id} value={session.id}>{session.name}</option>)}
        </select>
      </label>
      <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => void create(event)}>
        <label className="lab-label">New session name<input className="lab-input" name="session-name" required maxLength={120} /></label>
        <button type="submit" className="lab-button" disabled={busy}>Create session</button>
      </form>
    </div>}
    {current && <StudioDesk key={current.id} session={current} path={`${path}/matches`} players={players} memory={memory} save={save}
      deleteSession={() => void deleteSession(current)} />}
  </section>;
}

function StudioDesk({ session, path, players, memory, save, deleteSession }: {
  session: StudioSession; path: string; players: Player[]; memory: SelectionMemory; save: Save; deleteSession: () => void;
}) {
  const transport = useRef<StudioTransport>(null);
  const focus = useRef<HTMLDivElement>(null);
  const fileTask = useRef<AbortController>(null);
  const [files, setFiles] = useState<Record<string, File>>({});
  const [source, setSource] = useState(session.selected ?? session.recordings[0]?.id ?? '');
  const [cue, setCue] = useState<Cue>(() => ({ start: session.positions[session.selected ?? session.recordings[0]?.id ?? ''] ?? 0 }));
  const [editor, setEditor] = useState<Capture>();
  const [editorHost, setEditorHost] = useState<HTMLElement | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [checking, setChecking] = useState(false);
  const [submission, setSubmission] = useState(false);
  const [csv, setCsv] = useState<{ name: string; url: string }[]>([]);
  const exportUrls = useRef<string[]>([]);
  const [tab, setTab] = useState<'annotations' | 'bookmarks'>('annotations');
  const [recordingSettings, setRecordingSettings] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const feedbackPending = useRef(false);
  const lastDraft = useRef(editor);
  const [restore, setRestore] = useState<{ recording: string; cue: Cue }>();
  const active = session.recordings.find(({ id }) => id === source);
  const draftRecording = editor && session.recordings.find(({ id }) => id === editor.recording);
  const roster = orderPlayers(players, memory);
  const update = (change: (current: StudioSession) => StudioSession) => save(session.id, change);
  const reportError = (cause: unknown) => setError(cause instanceof Error ? cause.message : 'Local changes could not be saved.');

  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (feedbackPending.current) { event.preventDefault(); event.returnValue = ''; }
    };
    window.addEventListener('beforeunload', warn);
    const urls = exportUrls;
    return () => {
      window.removeEventListener('beforeunload', warn);
      fileTask.current?.abort();
      urls.current.forEach((url) => URL.revokeObjectURL(url));
    };
  }, []);

  function editDraft(value: Capture) {
    lastDraft.current = value;
    feedbackPending.current = true;
    setEditor(value);
  }

  useEffect(() => {
    if (!editor) return;
    const timer = window.setTimeout(() => {
      void save(session.id, (current) => lastDraft.current === editor ? { ...current, draft: editor } : current).then(() => {
        if (lastDraft.current === editor) feedbackPending.current = false;
      }).catch((cause: Error) => setError(cause.message));
    }, 350);
    return () => window.clearTimeout(timer);
  }, [editor, save, session.id]);

  function saveProgress(recording: string, at: number) {
    void update((current) => current.positions[recording] === at ? current : { ...current, positions: { ...current.positions, [recording]: at } })
      .catch(reportError);
  }

  function selectRecording(recording: string, to?: Cue, action: 'watch' | 'preview' | 'restore' = 'watch') {
    const previous = transport.current?.capture();
    if (source === recording) {
      if (to) {
        transport.current?.open(to);
        if (!files[source]) setCue(to);
      }
      return;
    }
    setSource(recording);
    const next = to ?? { start: session.positions[recording] ?? 0 };
    setCue(next);
    if (action === 'preview') return;
    void update((current) => ({ ...current, selected: recording, positions: {
      ...current.positions, ...(action === 'watch' && previous?.ready && source && { [source]: previous.at }), ...(to && { [recording]: to.start }),
    } })).catch(reportError);
  }

  function jump(recording: string, at: number, end?: number) {
    selectRecording(recording, { start: at, ...(end !== undefined && { end, play: true }) });
    if (!files[recording]) setError('Reselect the original file for this recording to open that moment.');
    else { setError(''); focus.current?.focus({ preventScroll: true }); }
  }

  function beginWorkflow(draft: Capture, playback: { at: number; playing: boolean } | undefined) {
    if (editor) return;
    setError('');
    transport.current?.pause();
    setEditorHost(transport.current?.overlayHost() ?? null);
    setRestore(source ? { recording: source, cue: { start: playback?.at ?? session.positions[source] ?? 0, play: playback?.playing ?? false } } : undefined);
    editDraft(draft);
  }

  function capture(seconds: number, bookmark?: Bookmark) {
    if (session.draft) { resumeDraft(); return; }
    const snap = transport.current?.capture();
    const recording = bookmark?.recording ?? source;
    const at = bookmark?.at ?? snap?.at;
    if (!recording || at === undefined || (!bookmark && !snap?.ready)) { setError('Attach and open a local recording first.'); return; }
    beginWorkflow(captureAt(recording, at, seconds, snap?.at ?? at, snap?.playing ?? false, eligibleSelection(memory.previous, players)), snap);
  }

  function resumeDraft() {
    if (!session.draft || editor) return;
    const draft = session.draft;
    beginWorkflow({ ...draft, recipients: eligibleSelection(draft.recipients, players) }, transport.current?.capture());
  }

  function closeEditor(resume: boolean) {
    const draft = editor;
    lastDraft.current = undefined;
    feedbackPending.current = false;
    setEditor(undefined);
    setEditorHost(null);
    setRestore(undefined);
    const savedLocation = restore ?? (draft ? { recording: draft.recording, cue: { start: draft.originMs, play: draft.wasPlaying } } : undefined);
    if (savedLocation) selectRecording(savedLocation.recording, { ...savedLocation.cue, play: resume || savedLocation.cue.play === true }, 'restore');
    requestAnimationFrame(() => {
      if (transport.current) transport.current.focus();
      else focus.current?.focus({ preventScroll: true });
    });
  }

  async function saveAnnotation() {
    if (!editor || !draftRecording) return;
    const note = buildAnnotation(editor, draftRecording, players);
    lastDraft.current = undefined;
    try {
      await save(session.id, (current) => {
        const next = { ...current, annotations: editor.id ? current.annotations.map((item) => item.id === note.id ? note : item) : [...current.annotations, note] };
        delete next.draft;
        return next;
      }, { remember: (value) => remember(note.recipients, value) });
    } catch (cause) { lastDraft.current = editor; throw cause; }
    if (editor.id && session.batches.some(({ status, noteIds }) => status === 'confirmed' && noteIds.includes(note.id))) {
      setNotice('Local annotation updated. The submitted match note keeps its original content.');
    } else setNotice(editor.id ? 'Annotation updated.' : 'Annotation saved.');
    closeEditor(true);
  }

  async function dismissEditor() {
    lastDraft.current = undefined;
    try { await update((current) => { if (!current.draft) return current; const next = { ...current }; delete next.draft; return next; }); }
    catch (cause) { lastDraft.current = editor; throw cause; }
    closeEditor(false);
  }

  function editAnnotation(note: Annotation) {
    if (session.draft) { resumeDraft(); return; }
    const snap = transport.current?.capture();
    const draft = { ...captureAt(note.recording, note.endMs, 0, snap?.at ?? note.startMs, snap?.playing ?? false,
      eligibleSelection(note.recipients, players)), id: note.id, start: timestamp(note.startMs), text: note.text };
    beginWorkflow(draft, snap);
  }

  function deleteAnnotation(note: Annotation) {
    const submitted = session.batches.some(({ noteIds, status }) => status !== 'rejected' && noteIds.includes(note.id));
    if (!window.confirm(submitted ? 'Delete this local annotation? This does not change any submitted or queued match notes.' : 'Delete this annotation?')) return;
    void update((current) => ({ ...current, annotations: current.annotations.filter(({ id }) => id !== note.id) })).catch(reportError);
  }

  function addBookmark() {
    const snap = transport.current?.capture();
    if (!snap?.ready || !source) { setError('Attach and open a local recording first.'); return; }
    const item = { id: crypto.randomUUID(), recording: source, at: snap.at, text: '' };
    void update((current) => ({ ...current, bookmarks: [...current.bookmarks, item] }))
      .then(() => setNotice(`Bookmark saved at ${timestamp(item.at)}.`)).catch(reportError);
  }

  useStudioShortcuts(!editor, () => transport.current, capture, addBookmark);

  async function attach(selected: File[], reattach?: StudioRecording) {
    if (!selected.length || fileTask.current) return;
    const abort = new AbortController();
    fileTask.current = abort;
    setChecking(true); setError('');
    try {
      if (reattach) {
        const file = selected[0]!;
        if (file.size !== reattach.size || !matchesFile(reattach, await inspectRecording(file, abort.signal))) {
          throw new Error('That file does not match this recording. Select the original video, even if it has been renamed.');
        }
        abort.signal.throwIfAborted();
        setFiles((current) => ({ ...current, [reattach.id]: file }));
        setNotice('Original recording reattached.');
      } else {
        const readings: { file: File; recording: StudioRecording }[] = [];
        const existing = [...session.recordings];
        const issues: string[] = [];
        for (const file of selected) {
          try {
            const metadata = await inspectRecording(file, abort.signal);
            if (existing.some((item) => matchesFile(item, metadata))) throw new Error('This video is already in the session. Use Reselect original file to reattach it.');
            const reference = recordingReference(file.name, existing);
            const recording = { ...metadata, id: crypto.randomUUID(), name: reference, reference };
            readings.push({ file, recording }); existing.push(recording);
          } catch (cause) {
            abort.signal.throwIfAborted();
            issues.push(`${file.name}: ${(cause as Error).message}`);
          }
        }
        if (readings.length) {
          const chosen = source || readings[0]!.recording.id;
          await update((current) => ({ ...current, selected: chosen, recordings: [...current.recordings, ...readings.map(({ recording }) => recording)] }));
          abort.signal.throwIfAborted();
          setFiles((current) => ({ ...current, ...Object.fromEntries(readings.map(({ recording, file }) => [recording.id, file])) }));
          if (!source) { setSource(chosen); setCue({ start: 0 }); }
          setNotice(`${readings.length} recording${readings.length === 1 ? '' : 's'} added.`);
        }
        if (issues.length) setError(issues.join('\n'));
      }
    } catch (cause) { if (!abort.signal.aborted) reportError(cause); }
    finally { if (!abort.signal.aborted) setChecking(false); fileTask.current = null; }
  }

  function renameSession(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = String(new FormData(event.currentTarget).get('name')).trim();
    if (name) void update((current) => ({ ...current, name })).then(() => setNotice('Session renamed.')).catch(reportError);
  }

  function move(id: string, offset: number) {
    void update((current) => {
      const recordings = [...current.recordings];
      const index = recordings.findIndex((item) => item.id === id);
      if (!recordings[index] || !recordings[index + offset]) return current;
      [recordings[index], recordings[index + offset]] = [recordings[index + offset]!, recordings[index]!];
      return { ...current, recordings };
    }).catch(reportError);
  }

  function prepareExport() {
    setError('');
    try {
      const parts = studioCsv(session.annotations, session.recordings);
      exportUrls.current.forEach((url) => URL.revokeObjectURL(url));
      const links = parts.map(({ csv: value }, index) => ({ name: csvFilename(session.name, index, parts.length),
        url: URL.createObjectURL(new Blob([value], { type: 'text/csv;charset=utf-8' })) }));
      exportUrls.current = links.map(({ url }) => url);
      setCsv(links);
    } catch (cause) { reportError(cause); }
  }

  const persistBookmark = async (id: string, text: string) => {
    await update((current) => ({ ...current, bookmarks: current.bookmarks.map((item) => item.id === id ? { ...item, text } : item) }));
  };

  const popup = editor && draftRecording && <AnnotationEditor draft={editor} players={roster} recording={draftRecording} attached={!!files[draftRecording.id]}
    change={editDraft} save={saveAnnotation} dismiss={dismissEditor}
    preview={(start, end) => selectRecording(draftRecording.id, { start, ...(end !== undefined && { end, play: true }) }, 'preview')}
    position={() => { const snap = transport.current?.capture(); return source === draftRecording.id && snap?.ready ? snap.at : undefined; }} />;

  return <div className="space-y-3" ref={focus} tabIndex={-1} aria-label="Analysis workspace">
    <div className="flex flex-wrap items-center gap-2">
      <h3 className="mr-auto break-all text-lg font-semibold">{session.name}</h3>
      {session.match && <span className="text-sm">{session.match.label}</span>}
      <button type="button" className="lab-button" onClick={prepareExport} disabled={!session.annotations.length}>Export CSV</button>
      <button type="button" className="lab-button" onClick={() => setSubmission(!submission)}>Match and submission</button>
      <details>
        <summary className="lab-link cursor-pointer px-2">Session settings</summary>
        <form className="mt-2 flex flex-wrap items-end gap-2" onSubmit={renameSession}>
          <label className="lab-label">Session name<input className="lab-input" key={session.name} name="name" defaultValue={session.name} required maxLength={120} /></label>
          <button type="submit" className="lab-button">Rename session</button>
          <button type="button" className="lab-button note-danger" onClick={deleteSession}>Delete session</button>
        </form>
        <p className="mt-2 text-xs text-[#b9c7bc]">Created {new Date(session.createdAt).toLocaleString()} · Updated {new Date(session.updatedAt).toLocaleString()}</p>
      </details>
    </div>
    {error && <p role="alert" className="lab-error whitespace-pre-wrap">{error}</p>}
    <p role="status" aria-live="polite" className="min-h-4 text-xs text-[#b9c7bc]">{notice}</p>
    {!!csv.length && <div className="flex flex-wrap gap-3" aria-label="CSV export files">
      {csv.map(({ url, name }) => <a className="lab-link" href={url} key={url} download={name}>{name}</a>)}
    </div>}
    {submission && <Submission session={session} path={path} close={() => setSubmission(false)} update={update} />}
    <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,2.3fr)_minmax(18rem,1fr)]">
      <section className="min-w-0 space-y-2 lg:sticky lg:top-2" aria-label="Recording and annotation controls">
        <div className="flex flex-wrap items-end gap-2">
          {!!session.recordings.length && <label className="lab-label">Local recording
            <select className="lab-input max-w-full" value={source} onChange={(event) => selectRecording(event.currentTarget.value)} disabled={checking}>
              {session.recordings.map(({ id, name }) => <option key={id} value={id}>{name}{files[id] ? '' : ' (file needed)'}</option>)}
            </select>
          </label>}
          <input ref={fileInput} className="sr-only" type="file" multiple accept="video/*,.mp4,.mov,.webm" aria-label="Select local video files"
            tabIndex={-1} disabled={checking} onChange={(event) => {
              void attach(Array.from(event.currentTarget.files ?? [])); event.currentTarget.value = '';
            }} />
          <button type="button" className="lab-button" disabled={checking} onClick={() => fileInput.current?.click()}>Add local recordings</button>
          {!!session.recordings.length && <button type="button" className="lab-button" aria-expanded={recordingSettings}
            onClick={() => setRecordingSettings(!recordingSettings)}>Recording settings</button>}
        </div>
        {checking && <p role="status">Checking video metadata and identity…</p>}
        {recordingSettings && <ol className="lab-panel space-y-2 p-3">
          {session.recordings.map((recording, index) => <li key={recording.id} className="flex flex-wrap items-end gap-2">
            <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => {
              event.preventDefault();
              const name = String(new FormData(event.currentTarget).get('name')).trim();
              if (name) void update((current) => ({ ...current, recordings: current.recordings.map((item) => item.id === recording.id ? { ...item, name } : item) })).catch(reportError);
            }}>
              <label className="lab-label">Recording name<input className="lab-input" name="name" defaultValue={recording.name} maxLength={160} required /></label>
              <button type="submit" className="lab-button">Save name</button>
            </form>
            <button type="button" className="lab-button" aria-label={`Move ${recording.name} up`} disabled={index === 0} onClick={() => move(recording.id, -1)}>↑</button>
            <button type="button" className="lab-button" aria-label={`Move ${recording.name} down`} disabled={index === session.recordings.length - 1} onClick={() => move(recording.id, 1)}>↓</button>
          </li>)}
        </ol>}
        {active && files[active.id] ? <StudioVideo ref={transport} recording={active.id} file={files[active.id]!} initial={cue}
          report={(at) => { if (!editor) saveProgress(active.id, at); }} /> : <div className="lab-panel grid min-h-40 place-content-center space-y-2 text-center">
          {active ? <>
            <p>Reselect the original file for <strong>{active.name}</strong>.</p>
            <label className="lab-label">Reselect original file
              <input className="lab-input" type="file" accept="video/*,.mp4,.mov,.webm" disabled={checking}
                onChange={(event) => { void attach(Array.from(event.currentTarget.files ?? []), active); event.currentTarget.value = ''; }} />
            </label>
          </> : <p>Add a local recording to start.</p>}
        </div>}
        <div className="flex flex-wrap gap-2" aria-label="Quick annotation">
          {presets.map(({ key, seconds }) => <button className="lab-button" type="button" disabled={!files[source]} key={key} onClick={() => capture(seconds)}>
            <kbd className="mr-1 text-xs">{key}</kbd> Last {seconds} s
          </button>)}
          <button type="button" className="lab-button" disabled={!files[source]} onClick={() => capture(10)}><kbd className="mr-1 text-xs">N</kbd> Custom annotation</button>
          <button type="button" className="lab-button" disabled={!files[source]} onClick={addBookmark}><kbd className="mr-1 text-xs">B</kbd> Private bookmark</button>
        </div>
        <details className="text-sm">
          <summary className="lab-link cursor-pointer">Keyboard shortcuts</summary>
          <p className="mt-2">Space plays or pauses. ← and → seek 5 s. Hold Shift to seek 15 s. + and − change speed. In the editor, Ctrl + Enter saves and Escape cancels.</p>
        </details>
      </section>
      <aside className="lab-panel min-w-0 space-y-3 p-3 sm:p-4">
        <div className="flex flex-wrap gap-2">
          <button type="button" className="lab-button" aria-pressed={tab === 'annotations'} onClick={() => setTab('annotations')}>Annotations</button>
          <button type="button" className="lab-button" aria-pressed={tab === 'bookmarks'} onClick={() => setTab('bookmarks')}>Private bookmarks</button>
        </div>
        {!editor && session.draft && <button type="button" className="lab-button" onClick={resumeDraft}>Resume unfinished annotation</button>}
        {tab === 'annotations' ? <AnnotationList session={session} players={players} jump={jump} edit={editAnnotation} remove={deleteAnnotation} />
          : <BookmarkList session={session} bookmarks={session.bookmarks} jump={jump} convert={(item) => capture(10, item)} update={persistBookmark}
            remove={(item) => { void update((current) => ({ ...current, bookmarks: current.bookmarks.filter(({ id }) => id !== item.id) })).catch(reportError); }} />}
      </aside>
    </div>
    {editorHost && popup ? createPortal(popup, editorHost) : popup}
  </div>;
}
