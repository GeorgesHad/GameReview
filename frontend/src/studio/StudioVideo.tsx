import { useEffect, useEffectEvent, useImperativeHandle, useRef, useState } from 'react';
import type { Ref } from 'react';
import { timestamp } from '../../../shared/contracts/matches';
import { initialPlayer, PlaybackSession } from '../playback/session';
import { VideoViewport } from '../playback/VideoViewport';

export type Cue = { start: number; end?: number; play?: boolean };
export type StudioTransport = {
  capture: () => { at: number; playing: boolean; ready: boolean };
  pause: () => void; toggle: () => void; seekBy: (seconds: number) => void; open: (cue: Cue) => void; changeSpeed: (direction: number) => void;
  overlayHost: () => HTMLElement | null;
  focus: () => void;
};

const speeds = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
const clock = (seconds: number) => timestamp(Math.floor(seconds) * 1000);

export function StudioVideo({ ref, recording, file, initial, report }: {
  ref: Ref<StudioTransport>; recording: string; file: File; initial: Cue; report: (at: number) => void;
}) {
  const video = useRef<HTMLVideoElement>(null);
  const container = useRef<HTMLElement>(null);
  const session = useRef<PlaybackSession>(null);
  const initialCue = useEffectEvent(() => initial);
  const [player, setPlayer] = useState(initialPlayer);
  const [speed, setSpeed] = useState(1);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [hidden, setHidden] = useState(false);
  const savedAt = useRef(0);
  const checkpoint = useRef<number | undefined>(undefined);
  const segment = useRef(false);
  const progress = useEffectEvent((at: number) => report(at));

  useEffect(() => {
    const media = video.current!;
    const url = URL.createObjectURL(file);
    const playback = new PlaybackSession(media, async () => ({ url, expiresIn: Infinity }), setPlayer, () => {
      progress(Math.round(media.currentTime * 1000));
    }, { local: true });
    session.current = playback;
    const cue = initialCue();
    segment.current = cue.end !== undefined;
    playback.open({ recording, start: cue.start / 1000, ...(cue.end !== undefined && { end: cue.end / 1000 }) }, cue.play ?? false);
    const savePosition = () => {
      if (!media.readyState || segment.current) return;
      const at = Math.round(media.currentTime * 1000);
      const now = performance.now();
      if (now - savedAt.current >= 5000) {
        savedAt.current = now;
        progress(at);
      }
    };
    const saveOnPause = () => { if (media.readyState && !segment.current) progress(Math.round(media.currentTime * 1000)); };
    media.addEventListener('timeupdate', savePosition);
    media.addEventListener('pause', saveOnPause);
    return () => {
      window.clearTimeout(checkpoint.current);
      media.removeEventListener('timeupdate', savePosition);
      media.removeEventListener('pause', saveOnPause);
      playback.close();
      URL.revokeObjectURL(url);
      session.current = null;
    };
  }, [recording, file]);

  useEffect(() => {
    const changed = () => {
      setFullscreen(document.fullscreenElement === container.current);
      setHidden(false);
    };
    document.addEventListener('fullscreenchange', changed);
    return () => document.removeEventListener('fullscreenchange', changed);
  }, []);

  useEffect(() => {
    if (!expanded) return;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.repeat && !event.defaultPrevented && !container.current?.querySelector('dialog[open]')) setExpanded(false);
    };
    document.addEventListener('keydown', escape);
    return () => { document.body.style.overflow = overflow; document.removeEventListener('keydown', escape); };
  }, [expanded]);

  function open(cue: Cue) {
    segment.current = cue.end !== undefined;
    session.current?.open({ recording, start: cue.start / 1000, ...(cue.end !== undefined && { end: cue.end / 1000 }) }, cue.play ?? false);
  }

  function seek(seconds: number) {
    const media = video.current;
    if (!media || !Number.isFinite(media.duration)) return;
    const at = Math.min(media.duration, Math.max(0, seconds));
    if (segment.current) open({ start: at * 1000, play: session.current?.wantsPlayback ?? false });
    else session.current?.seek(at);
    window.clearTimeout(checkpoint.current);
    if (media.readyState) checkpoint.current = window.setTimeout(() => report(Math.round(at * 1000)), 250);
  }

  function rate(value: number) {
    const media = video.current;
    if (!media) return;
    media.defaultPlaybackRate = value;
    media.playbackRate = value;
    setSpeed(value);
  }

  useImperativeHandle(ref, () => ({
    capture() {
      const media = video.current;
      return { at: Math.round((media?.currentTime ?? 0) * 1000), playing: session.current?.wantsPlayback ?? false,
        ready: !!media?.readyState && !player.pending && !player.error };
    },
    pause() { if (session.current?.wantsPlayback) session.current.toggle(); },
    toggle() { session.current?.toggle(); },
    seekBy(seconds) { seek((video.current?.currentTime ?? 0) + seconds); },
    open,
    overlayHost() {
      const element = container.current;
      return expanded || document.fullscreenElement === element ? element : null;
    },
    focus() { container.current?.focus({ preventScroll: true }); },
    changeSpeed(direction) {
      rate(speeds[Math.min(speeds.length - 1, Math.max(0, speeds.indexOf(speed) + direction))]!);
    },
  }));

  const immersive = fullscreen || expanded;
  useEffect(() => {
    if (immersive) container.current?.focus({ preventScroll: true });
  }, [immersive]);

  async function expand() {
    if (expanded) { setExpanded(false); setHidden(false); return; }
    if (fullscreen) { await document.exitFullscreen(); return; }
    try {
      if (!container.current?.requestFullscreen) { setExpanded(true); return; }
      await container.current.requestFullscreen();
    } catch { setExpanded(true); }
  }

  return <section className={`video-player rounded-xl border border-emerald-100/15 p-2 ${expanded ? 'video-expanded' : ''}`} ref={container}
    tabIndex={-1} aria-label="Local recording player">
    {immersive && <div className="video-fullscreen-status">
      <span className="video-clock">{clock(player.time)}</span>
      <button type="button" className="lab-button bg-black/75" onClick={() => setHidden(!hidden)}>{hidden ? 'Show controls' : 'Hide controls'}</button>
      <button type="button" className="lab-button bg-black/75" onClick={() => void expand()}>Exit fullscreen</button>
    </div>}
    <VideoViewport videoRef={video} recording={recording} active={!!player.duration} immersive={immersive}
      toggleControls={() => setHidden(!hidden)} controlsHidden={immersive && hidden && !player.error} onActivity={() => {}}>
      {player.error && <p role="alert" className="lab-error">{player.error}</p>}
      {player.message && <p role="status" className="text-sm">{player.message}</p>}
      <div className="flex items-center gap-2">
        <input aria-label="Local video position" className="min-w-0 grow accent-[#c3f27d]" type="range" min={0} max={player.duration || 1}
          step={0.01} value={Math.min(player.time, player.duration)} disabled={!player.duration || !!player.error}
          onChange={(event) => seek(event.currentTarget.valueAsNumber)} />
        <output className="shrink-0 text-sm tabular-nums">{clock(player.time)} / {clock(player.duration)}</output>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button className="lab-button" type="button" disabled={!player.duration || !!player.error}
          onClick={() => session.current?.toggle()}>
          {player.wantsPlayback ? 'Pause' : 'Play'}
        </button>
        <button className="lab-button" type="button" onClick={() => seek((video.current?.currentTime ?? 0) - 5)}>−5 s</button>
        <button className="lab-button" type="button" onClick={() => seek((video.current?.currentTime ?? 0) + 5)}>+5 s</button>
        <label className="lab-label video-setting flex-row items-center gap-2">Speed
          <select className="lab-input" value={speed} onChange={(event) => rate(Number(event.currentTarget.value))}>
            {speeds.map((value) => <option key={value} value={value}>{value}×</option>)}
          </select>
        </label>
        <button className="lab-button" type="button" onClick={() => { video.current!.muted = !muted; setMuted(!muted); }}>{muted ? 'Unmute' : 'Mute'}</button>
        <label className="lab-label video-setting flex-row items-center gap-2">Volume
          <input className="w-20 accent-[#c3f27d]" type="range" min={0} max={1} step={0.05} value={volume}
            onChange={(event) => { video.current!.volume = event.currentTarget.valueAsNumber; setVolume(event.currentTarget.valueAsNumber); }} />
        </label>
        {!immersive && <button className="lab-button" type="button" onClick={() => void expand()}>Fullscreen</button>}
      </div>
    </VideoViewport>
  </section>;
}
