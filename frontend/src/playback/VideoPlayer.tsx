import { memo, useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { timestamp } from '../../../shared/contracts/matches';
import type { MatchRecording, Note } from '../../../shared/contracts/matches';
import type { SignedVideoUrl } from '../../../shared/contracts/video-poc';
import { applicationApi } from '../application/api';
import { PlaybackSession, initialPlayer } from './session';
import type { Clip } from './session';
import { VideoViewport } from './VideoViewport';

const speeds = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
const stamp = (seconds: number) => timestamp(Math.floor(Math.max(0, seconds)) * 1000);
const clipStamp = (seconds: number) => timestamp(Math.round(Math.max(0, seconds) * 10) * 100);
type Choice = { clip: Clip; noteId?: string; automatic?: boolean };

export function VideoPlayer({ path, recordings, notes = [], mode, initialRecording, previewNote, visibleNotes, onNoteOpened, clipAction, close }: {
  path: string; recordings: MatchRecording[]; notes?: Note[]; mode: 'full' | 'highlights' | 'preview';
  initialRecording?: string | undefined; previewNote?: Note; visibleNotes?: Note[];
  onNoteOpened?: (note: Note) => void; clipAction?: (note: Note) => ReactNode; close?: () => void;
}) {
  const video = useRef<HTMLVideoElement>(null);
  const container = useRef<HTMLElement>(null);
  const session = useRef<PlaybackSession | null>(null);
  const current = useRef<Choice | undefined>(undefined);
  const [selection, setChoice] = useState<Choice | undefined>(() => initialRecording
    ? { clip: { recording: initialRecording, start: 0 } } : undefined);
  const previewClip = useMemo<Clip | undefined>(() => previewNote
    ? { recording: previewNote.recording, start: previewNote.startMs / 1000, end: previewNote.endMs / 1000 } : undefined, [previewNote]);
  const choice: Choice | undefined = previewClip ? { clip: previewClip } : selection;
  const [player, setPlayer] = useState(initialPlayer);
  const [speed, setSpeed] = useState(1);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [idle, setIdle] = useState(false);
  const [manuallyHidden, setManuallyHidden] = useState(false);
  const [interaction, setInteraction] = useState({ pressed: false, time: 0 });
  const immersive = fullscreen || expanded;
  const hidden = immersive && !player.error && (manuallyHidden || (idle && player.playing));
  const exit = useRef<HTMLButtonElement>(null);
  const enter = useRef<HTMLButtonElement>(null);
  const active = recordings.find((recording) => recording.id === choice?.clip.recording);
  const highlightIndex = notes.findIndex((note) => note.id === choice?.noteId);

  const choose = useCallback((next: Choice, play = true) => {
    current.current = next;
    setChoice(next);
    session.current?.open(next.clip, play);
  }, []);

  const chooseNote = useCallback((note: Note, automatic = false) => {
    onNoteOpened?.(note);
    const highlight = mode === 'highlights';
    choose({
      clip: { recording: note.recording, start: note.startMs / 1000, ...(highlight && { end: note.endMs / 1000 }) },
      noteId: note.id, automatic,
    }, highlight || !current.current || !!session.current?.wantsPlayback);
  }, [choose, mode, onNoteOpened]);

  const finished = useEffectEvent(() => {
    const selected = current.current;
    if (!selected) return;
    if (mode === 'full') {
      const next = recordings[recordings.findIndex((item) => item.id === selected.clip.recording) + 1];
      if (next) choose({ clip: { recording: next.id, start: 0 } });
    } else if (selected.automatic) {
      const next = notes[notes.findIndex((item) => item.id === selected.noteId) + 1];
      if (next) chooseNote(next, true);
      else {
        current.current = { ...selected, automatic: false };
        setChoice(current.current);
      }
    }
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

  useEffect(() => {
    if (!immersive || !player.playing || hidden || interaction.pressed) return;
    const timer = window.setTimeout(() => {
      if (!container.current?.querySelector('.video-controls :focus-visible')) setIdle(true);
    }, 2800);
    return () => window.clearTimeout(timer);
  }, [immersive, player.playing, hidden, interaction]);

  function onActivity(pressed: boolean) {
    setIdle(false);
    setInteraction({ pressed, time: performance.now() });
  }

  function toggleControls() {
    setIdle(false);
    setManuallyHidden(!hidden);
  }

  async function expand() {
    if (expanded) { setExpanded(false); return; }
    if (fullscreen) { await document.exitFullscreen(); return; }
    setManuallyHidden(false);
    onActivity(false);
    try {
      if (!container.current?.requestFullscreen) { setExpanded(true); return; }
      await container.current.requestFullscreen();
    } catch { setExpanded(true); }
  }

  function stop() {
    session.current?.close();
    current.current = undefined;
    setChoice(undefined);
    setPlayer(initialPlayer);
  }

  function stopAutomatic() {
    if (!choice) return;
    current.current = { ...choice, automatic: false };
    setChoice(current.current);
    if (session.current?.wantsPlayback) session.current.toggle();
  }

  const clip = choice?.clip;
  const bounded = clip?.end !== undefined;
  const duration = player.duration || (active?.durationMs ?? 0) / 1000;
  const start = bounded ? clip.start : 0;
  const end = Math.max(start, Math.min(duration, clip?.end ?? Infinity));
  const ready = !!active && player.duration > 0 && !player.error;
  const videoId = active?.id;
  const activeNotes = useMemo(() => mode === 'full' ? notes.filter((note) => note.recording === videoId) : [], [mode, notes, videoId]);
  const time = Math.max(start, Math.min(end, player.time));
  const clock = bounded ? clipStamp : stamp;
  const elapsed = clock(time - start);
  const total = clock(end - start);

  return <>
    <section ref={container} className={`lab-panel video-player ${expanded ? 'video-expanded' : ''}`}>
      {immersive && <div className="video-fullscreen-status">
        <span className="video-clock" aria-label="Current playback time">{stamp(player.time)}</span>
        <div className="flex gap-2">
          <button type="button" className="lab-button" aria-label={hidden ? 'Show playback controls' : 'Hide playback controls'} onClick={toggleControls}>{hidden ? 'Show controls' : 'Hide controls'}</button>
          <button ref={exit} type="button" className="lab-button" onClick={() => void expand()}>Exit fullscreen</button>
        </div>
      </div>}
      <div className="video-inline-header flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-lg font-semibold break-words">{active?.title ?? (mode === 'highlights' ? 'My highlights' : 'Match videos')}</h3>
        <div className="flex flex-wrap gap-2">
          <button ref={enter} className="lab-button" onClick={() => void expand()}>Fullscreen</button>
          {close ? <button className="lab-button" onClick={close}>Close preview</button>
            : active && !previewNote && <button className="lab-button" onClick={stop}>Stop video</button>}
        </div>
      </div>
      <VideoViewport videoRef={video} active={!!active} recording={active?.id ?? ''} immersive={immersive}
        controlsHidden={hidden} onActivity={onActivity} toggleControls={toggleControls}>
        {mode !== 'highlights' && !previewNote && <label className="lab-label video-setting">Video<select className="lab-input max-w-full" value={active?.id ?? ''}
          onChange={(event) => choose({ clip: { recording: event.target.value, start: 0 } }, mode !== 'preview')}>
          <option value="" disabled>Select a video</option>
          {recordings.map((recording) => <option key={recording.id} value={recording.id}>{recording.title}</option>)}
        </select></label>}
        {player.message && <p role="status">{player.message}</p>}
        {player.error && <div className="flex flex-wrap items-center gap-3">
          <p className="lab-error" role="alert">{player.error}</p>
          {!player.denied && <button className="lab-button" onClick={() => session.current?.retry()}>Retry video</button>}
        </div>}
        {active && <>
          <div className="relative">
            <input type="range" aria-label="Video position" aria-valuetext={`${elapsed} of ${total}`} className="h-11 w-full accent-[#c3f27d]" min={start}
              max={end} step="any" value={time} disabled={!ready} onChange={(event) => session.current?.seek(event.target.valueAsNumber)} />
            {ready && activeNotes.map((note) => <span key={note.id} aria-hidden="true" className="pointer-events-none absolute top-8 size-1.5 rounded-full bg-[#f5cb83]"
              style={{ left: `${Math.min(99, (100 * note.startMs) / (1000 * end))}%` }} />)}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button className="lab-button lab-primary" disabled={!!player.error} onClick={() => session.current?.toggle()}>
              {player.playing || (player.pending && player.wantsPlayback) ? 'Pause' : 'Play'}
            </button>
            <button className="lab-button" disabled={!ready} onClick={() => session.current?.seek((video.current?.currentTime ?? 0) - 10)}>−10 s</button>
            <button className="lab-button" disabled={!ready} onClick={() => session.current?.seek((video.current?.currentTime ?? 0) + 10)}>+10 s</button>
            <span className="text-sm tabular-nums">{elapsed} / {total}</span>
            <label className="lab-label video-setting">Speed<select className="lab-input" value={speed} onChange={(event) => {
              const rate = Number(event.target.value);
              const media = video.current!;
              media.defaultPlaybackRate = rate;
              media.playbackRate = rate;
              setSpeed(rate);
            }}>{speeds.map((rate) => <option key={rate} value={rate}>{rate}×</option>)}</select></label>
            <button className="lab-button" onClick={() => { video.current!.muted = !muted; setMuted(!muted); }}>{muted ? 'Unmute' : 'Mute'}</button>
            <label className="lab-label video-setting">Volume<input type="range" className="h-9 w-24 accent-[#c3f27d]" min={0} max={1} step={0.05} value={volume}
              onChange={(event) => { video.current!.volume = event.target.valueAsNumber; setVolume(event.target.valueAsNumber); }} /></label>
          </div>
        </>}
        {mode === 'highlights' && !!notes.length && <div className="flex flex-wrap gap-2">
          <button className="lab-button" onClick={() => chooseNote(notes[0]!, true)}>Play all highlights</button>
          {choice?.automatic && <button className="lab-button" onClick={stopAutomatic}>Stop automatic playback</button>}
          {highlightIndex >= 0 && <>
            <button className="lab-button" disabled={highlightIndex === 0}
              onClick={() => chooseNote(notes[highlightIndex - 1]!, choice?.automatic)}>Previous highlight</button>
            <button className="lab-button" onClick={() => chooseNote(notes[highlightIndex]!, choice?.automatic)}>Replay highlight</button>
            <button className="lab-button" disabled={highlightIndex + 1 >= notes.length}
              onClick={() => chooseNote(notes[highlightIndex + 1]!, choice?.automatic)}>Next highlight</button>
          </>}
        </div>}
      </VideoViewport>
    </section>
    {mode !== 'preview' && <ReviewNotes notes={visibleNotes ?? notes} recordings={recordings} selected={choice?.noteId}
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
