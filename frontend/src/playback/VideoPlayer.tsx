import { memo, useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { timestamp } from '../../../shared/contracts/matches';
import type { MatchRecording, Note } from '../../../shared/contracts/matches';
import type { SignedVideoUrl } from '../../../shared/contracts/video-poc';
import { applicationApi } from '../application/api';
import { PlayerIcon } from './PlayerIcon';
import { PlaybackSession, initialPlayer } from './session';
import type { Clip } from './session';
import { VideoViewport } from './VideoViewport';

const speeds = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
const skipSeconds = 10;
const stamp = (seconds: number) => timestamp(Math.floor(Math.max(0, seconds)) * 1000);
const clipStamp = (seconds: number) => timestamp(Math.round(Math.max(0, seconds) * 1000));
const compactClock = (time: string) => time.replace(/^00:/, '').replace(/\.(\d)\d*$/, '.$1');
const noteClip = (note: Note): Clip => ({ recording: note.recording, start: note.startMs / 1000, end: note.endMs / 1000 });
type Choice = { clip: Clip; noteId?: string };
type Feedback = { icon: 'play' | 'pause' | 'back' | 'forward'; text?: string };

export function VideoPlayer({ path, recordings, notes, mode, initialRecording, previewNote, visibleNotes, noteFilter, onNoteOpened, clipAction, close }: {
  path: string; recordings: MatchRecording[]; notes?: Note[]; mode: 'full' | 'highlights' | 'preview';
  initialRecording?: string | undefined; previewNote?: Note; visibleNotes?: Note[]; noteFilter?: string;
  onNoteOpened?: (note: Note) => void; clipAction?: (note: Note) => ReactNode; close?: () => void;
}) {
  const video = useRef<HTMLVideoElement>(null);
  const container = useRef<HTMLElement>(null);
  const session = useRef<PlaybackSession | null>(null);
  const current = useRef<Choice | undefined>(undefined);
  const [selection, setChoice] = useState<Choice | undefined>(() => initialRecording
    ? { clip: { recording: initialRecording, start: 0 } } : undefined);
  const previewClip = useMemo(() => previewNote ? noteClip(previewNote) : undefined, [previewNote]);
  const choice: Choice | undefined = previewClip ? { clip: previewClip } : selection;
  const [player, setPlayer] = useState(initialPlayer);
  const [speed, setSpeed] = useState(1);
  const [muted, setMuted] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [idle, setIdle] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>();
  const [noteOpen, setNoteOpen] = useState(false);
  const [navigation, setNavigation] = useState<{ filter: string | undefined; ids: string[] }>();
  const hideTimer = useRef<number | undefined>(undefined);
  const feedbackTimer = useRef<number | undefined>(undefined);
  const pressed = useRef(false);
  const exit = useRef<HTMLButtonElement>(null);
  const enter = useRef<HTMLButtonElement>(null);
  const immersive = fullscreen || expanded;
  const hidden = idle && player.playing && !player.pending && !player.error;
  const active = recordings.find((recording) => recording.id === choice?.clip.recording);
  const noteId = choice?.noteId;
  const applicable = visibleNotes ?? notes;
  const activeNote = noteId ? notes?.find((note) => note.id === noteId) : undefined;
  const queue = useMemo(() => {
    if (!noteId || !notes) return [];
    // Opening a note can remove it from Unviewed. Keep the queue stable until the user changes filters or starts from the list again.
    const ids = new Set(navigation && navigation.filter === noteFilter ? navigation.ids : applicable?.map(({ id }) => id));
    ids.add(noteId);
    return notes.filter(({ id }) => ids.has(id));
  }, [applicable, navigation, noteFilter, noteId, notes]);
  const noteIndex = queue.findIndex(({ id }) => id === noteId);

  const choose = useCallback((next: Choice, play = true) => {
    current.current = next;
    setChoice(next);
    session.current?.open(next.clip, play);
  }, []);

  const finished = useEffectEvent(() => {
    const selected = current.current;
    if (mode !== 'full' || !selected || selected.noteId) return;
    const next = recordings[recordings.findIndex((item) => item.id === selected.clip.recording) + 1];
    if (next) choose({ clip: { recording: next.id, start: 0 } });
  });

  useEffect(() => {
    const playback = new PlaybackSession(video.current!, (recording, signal) =>
      applicationApi<SignedVideoUrl>(`${path}/recordings/${encodeURIComponent(recording)}/playback`, { method: 'POST', signal }),
    setPlayer, () => finished());
    session.current = playback;
    if (initialRecording) {
      const start = { clip: { recording: initialRecording, start: 0 } };
      current.current = start;
      playback.open(start.clip, mode !== 'preview');
    }
    return () => { session.current = null; playback.close(); };
  }, [path, mode, initialRecording]);

  useEffect(() => {
    if (previewClip) session.current?.open(previewClip, false);
  }, [path, mode, initialRecording, previewClip]);

  useEffect(() => {
    const change = () => setFullscreen(document.fullscreenElement === container.current);
    document.addEventListener('fullscreenchange', change);
    return () => document.removeEventListener('fullscreenchange', change);
  }, []);

  useEffect(() => {
    if (!expanded) return;
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') setExpanded(false); };
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    window.addEventListener('keydown', escape);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener('keydown', escape);
    };
  }, [expanded]);

  useEffect(() => {
    if (!immersive) return;
    exit.current?.focus({ preventScroll: true });
    const returnFocus = enter.current;
    const siblings: HTMLElement[] = [];
    let node: HTMLElement | null = container.current;
    while (node && node.parentElement && node !== document.body) {
      for (const sibling of node.parentElement.children) {
        if (sibling !== node && sibling instanceof HTMLElement && !sibling.inert) {
          sibling.setAttribute('inert', '');
          siblings.push(sibling);
        }
      }
      node = node.parentElement;
    }
    return () => {
      for (const sibling of siblings) sibling.removeAttribute('inert');
      returnFocus?.focus({ preventScroll: true });
    };
  }, [immersive]);

  const scheduleHide = useCallback(() => {
    window.clearTimeout(hideTimer.current);
    hideTimer.current = window.setTimeout(() => {
      if (!pressed.current && !container.current?.querySelector('.player-controls :focus-visible, .player-note-actions :focus-visible')) setIdle(true);
    }, 2800);
  }, []);

  useEffect(() => {
    if (player.playing) scheduleHide();
    return () => window.clearTimeout(hideTimer.current);
  }, [player.playing, scheduleHide]);

  useEffect(() => () => window.clearTimeout(feedbackTimer.current), []);

  const wake = useCallback(() => {
    setIdle(false);
    scheduleHide();
  }, [scheduleHide]);

  useEffect(() => {
    const release = () => {
      if (!pressed.current) return;
      pressed.current = false;
      wake();
    };
    window.addEventListener('pointerup', release);
    window.addEventListener('pointercancel', release);
    return () => {
      window.removeEventListener('pointerup', release);
      window.removeEventListener('pointercancel', release);
    };
  }, [wake]);

  function onActivity(held: boolean) {
    pressed.current = held;
    wake();
  }

  function flash(value: Feedback) {
    setFeedback(value);
    window.clearTimeout(feedbackTimer.current);
    feedbackTimer.current = window.setTimeout(() => setFeedback(undefined), 650);
  }

  function toggle() {
    if (!active || player.error) return;
    wake();
    flash({ icon: session.current?.wantsPlayback ? 'pause' : 'play' });
    session.current?.toggle();
  }

  function skip(direction: -1 | 1) {
    if (!ready || player.pending || !video.current) return;
    session.current?.seek(video.current.currentTime + skipSeconds * direction);
    flash({ icon: direction === -1 ? 'back' : 'forward', text: direction === -1 ? '−10 s' : '+10 s' });
  }

  async function expand() {
    wake();
    if (expanded) { setExpanded(false); return; }
    if (fullscreen) { await document.exitFullscreen(); return; }
    try {
      if (!container.current?.requestFullscreen) { setExpanded(true); return; }
      await container.current.requestFullscreen();
    } catch { setExpanded(true); }
  }

  const chooseNote = useCallback((note: Note, fromList = true) => {
    const selected = fromList ? applicable ?? [] : queue;
    setNavigation({ filter: noteFilter, ids: selected.map(({ id }) => id) });
    setNoteOpen(!fromList);
    onNoteOpened?.(note);
    choose({ clip: noteClip(note), noteId: note.id });
    wake();
    requestAnimationFrame(() => {
      const player = container.current;
      if (!player || document.fullscreenElement === player || player.classList.contains('video-expanded')) return;
      const viewport = player.querySelector('.player-frame')?.getBoundingClientRect();
      if (viewport && viewport.top >= 8 && viewport.top + Math.min(viewport.height, 160) <= window.innerHeight) return;
      player.scrollIntoView({ block: 'start', behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
    });
  }, [applicable, choose, noteFilter, onNoteOpened, queue, wake]);

  const clip = choice?.clip;
  const bounded = clip?.end !== undefined;
  const duration = player.duration || (active?.durationMs ?? 0) / 1000;
  const start = bounded ? clip.start : 0;
  const end = Math.max(start, Math.min(duration, clip?.end ?? Infinity));
  const ready = !!active && player.duration > 0 && !player.error;
  const markers = useMemo(() => mode === 'full' && !bounded ? notes?.filter((note) => note.recording === active?.id) : undefined,
    [mode, bounded, notes, active?.id]);
  const time = Math.max(start, Math.min(end, player.time));
  const clock = bounded ? clipStamp : stamp;
  const elapsed = clock(time - start);
  const total = clock(end - start);
  const playing = player.playing || (player.pending && player.wantsPlayback);
  const showPlay = !!active && !player.pending && !player.error && !playing;
  const shownFeedback = feedback ?? (showPlay ? { icon: 'play' as const } : undefined);

  return <>
    <section ref={container} className={`video-player shared-player ${expanded ? 'video-expanded' : ''}`} aria-label="Video player">
      {immersive && <div className="video-fullscreen-status shared-fullscreen-status">
        <span className="video-clock" aria-label="Current playback time">{stamp(player.time)}</span>
        <button ref={exit} type="button" className="player-icon" aria-label="Exit fullscreen" title="Exit fullscreen" onClick={() => void expand()}>
          <PlayerIcon name="exit" />
        </button>
      </div>}
      <div className="video-inline-header flex flex-wrap items-center justify-between gap-2">
        <h3 className="min-w-0 max-w-full font-semibold break-words">{active?.title ?? (mode === 'highlights' ? 'My highlights' : 'Match videos')}</h3>
        {mode !== 'highlights' && !previewNote && recordings.length > 1 && <label className="lab-label min-w-0 max-w-full">
          <span className="sr-only">Video</span><select className="lab-input max-w-full" value={noteId ? '' : active?.id ?? ''}
            onChange={(event) => { choose({ clip: { recording: event.target.value, start: 0 } }, mode !== 'preview'); wake(); }}>
            <option value="" disabled>Choose a full recording</option>
            {recordings.map((recording) => <option key={recording.id} value={recording.id}>{recording.title}</option>)}
          </select>
        </label>}
        {mode === 'full' && noteId && recordings.length === 1 && <button className="lab-button" onClick={() => {
          choose({ clip: { recording: recordings[0]!.id, start: 0 } }); wake();
        }}>Watch full recording</button>}
        {close && <button type="button" className="lab-button" onClick={close}>Close preview</button>}
      </div>
      <div className="player-picture">
        <VideoViewport videoRef={video} active={!!active} recording={active?.id ?? ''} immersive={immersive}
          controlsHidden={hidden} onActivity={onActivity} surface={{ play: toggle, skip, wake }}>
          {player.message && <p role="status" className="player-message">{player.message}</p>}
          {player.error && <div className="flex flex-wrap items-center gap-2">
            <p className="lab-error" role="alert">{player.error}</p>
            {!player.denied && <button className="lab-button" onClick={() => session.current?.retry()}>Retry video</button>}
          </div>}
          {active && <div className="player-timeline relative">
            <input type="range" aria-label="Video position" aria-valuetext={`${elapsed} of ${total}`} className="player-seek" min={start}
              max={end} step="any" value={time} disabled={!ready} onChange={(event) => session.current?.seek(event.target.valueAsNumber)} />
            {ready && markers?.map((note) => <span key={note.id} aria-hidden="true" className="player-marker"
              style={{ left: `${Math.min(99, (100 * note.startMs) / (1000 * end))}%` }} />)}
          </div>}
          <div className="player-control-row">
            {active && <>
              <button type="button" className="player-icon" aria-label={playing ? 'Pause' : 'Play'} title={playing ? 'Pause' : 'Play'}
                disabled={!!player.error} onClick={toggle}><PlayerIcon name={playing ? 'pause' : 'play'} /></button>
              <span className="player-elapsed">{compactClock(elapsed)} / {compactClock(total)}</span>
              <label className="ml-auto">
                <span className="sr-only">Speed</span><select className="player-rate" value={speed} onChange={(event) => {
                  const rate = Number(event.target.value);
                  const media = video.current!;
                  media.defaultPlaybackRate = rate;
                  media.playbackRate = rate;
                  setSpeed(rate);
                }}>{speeds.map((rate) => <option key={rate} value={rate}>{rate}×</option>)}</select>
              </label>
              <button className="player-icon" aria-label={muted ? 'Unmute' : 'Mute'} title={muted ? 'Unmute' : 'Mute'}
                onClick={() => { video.current!.muted = !muted; setMuted(!muted); }}><PlayerIcon name={muted ? 'muted' : 'sound'} /></button>
            </>}
            <button ref={enter} type="button" hidden={immersive} className="player-icon ml-auto" aria-label="Fullscreen"
              title="Fullscreen" onClick={() => void expand()}><PlayerIcon name="fullscreen" /></button>
          </div>
        </VideoViewport>
        {shownFeedback && <div aria-hidden="true" className={`player-feedback ${shownFeedback.icon}`}>
          <PlayerIcon name={shownFeedback.icon} />{shownFeedback.text && <span>{shownFeedback.text}</span>}
        </div>}
        {activeNote && <div className="player-note-ui" data-hidden={hidden && !noteOpen} onPointerMove={wake}>
          <div className="player-note-actions" role="group" aria-label="Note navigation" onFocus={wake}>
            <button type="button" className="player-icon" aria-label="Previous note" title="Previous note" disabled={noteIndex <= 0}
              onClick={() => chooseNote(queue[noteIndex - 1]!, false)}><PlayerIcon name="previous" /></button>
            <button type="button" className="player-note-toggle" aria-expanded={noteOpen}
              onClick={() => { setNoteOpen(!noteOpen); wake(); }}>{noteOpen ? 'Hide note' : 'Show note'}</button>
            <button type="button" className="player-icon" aria-label="Next note" title="Next note"
              disabled={noteIndex < 0 || noteIndex >= queue.length - 1}
              onClick={() => chooseNote(queue[noteIndex + 1]!, false)}><PlayerIcon name="next" /></button>
            <span className="player-note-counter">Note {noteIndex + 1} of {queue.length}</span>
          </div>
          {noteOpen && <aside className="player-note-text" aria-label="Active note" tabIndex={0}>
            <div className="text-xs text-emerald-100">{timestamp(activeNote.startMs)} – {timestamp(activeNote.endMs)}
              {activeNote.publisher && ` · ${activeNote.publisher}`}</div>
            <div className="mt-1 whitespace-pre-wrap break-words">{activeNote.text}</div>
          </aside>}
        </div>}
      </div>
    </section>
    {mode !== 'preview' && <ReviewNotes notes={applicable ?? []} recordings={recordings} selected={noteId}
      select={chooseNote} {...(clipAction && { clipAction })} />}
  </>;
}

const ReviewNotes = memo(function ReviewNotes({ notes, recordings, selected, select, clipAction }: {
  notes: Note[]; recordings: MatchRecording[]; selected: string | undefined; select: (note: Note) => void; clipAction?: (note: Note) => ReactNode;
}) {
  const titles = new Map(recordings.map((recording) => [recording.id, recording.title]));
  return <section className="lab-panel space-y-3">
    <h3 className="text-lg font-semibold">My notes ({notes.length})</h3>
    {notes.length ? <ol className="space-y-2">{notes.map((note, index) => <li key={note.id}>
      <button className="review-note" aria-current={selected === note.id ? 'true' : undefined} onClick={() => select(note)}>
        <span className="block font-semibold">{index + 1}. {titles.get(note.recording)} · {timestamp(note.startMs)} – {timestamp(note.endMs)}</span>
        <span className="block text-sm text-[#b9c7bc]">{note.audience === 'category' ? 'All players' : 'For you'}</span>
        {clipAction && <span className="block text-xs text-[#b9c7bc]">{note.viewedAt ? 'Viewed' : 'Unviewed'}{note.publisher && ` · ${note.publisher}`}</span>}
        <span className="block whitespace-pre-wrap">{note.text}</span>
      </button>
      {clipAction?.(note)}
    </li>)}</ol> : <p>There are no notes for you in this match.</p>}
  </section>;
});
