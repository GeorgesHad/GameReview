import { memo, useEffect, useRef, useState } from 'react';
import type { PointerEvent, ReactNode, RefObject } from 'react';
import { clampView, originalView, zoomAt } from './zoom';
import type { Point, View } from './zoom';

function gesture(pointers: Map<number, Point>) {
  const [first, second] = pointers.values();
  if (!first || !second) return;
  return { center: { x: (first.x + second.x) / 2, y: (first.y + second.y) / 2 }, span: Math.hypot(first.x - second.x, first.y - second.y) };
}

type SurfaceControls = { play: () => void; skip: (direction: -1 | 1) => void; wake: () => void };

export const VideoViewport = memo(function VideoViewport({ videoRef, recording, active, immersive, toggleControls, children, controlsHidden, onActivity, surface }: {
  videoRef: RefObject<HTMLVideoElement | null>; recording: string; active: boolean;
  immersive: boolean; toggleControls?: () => void; children: ReactNode;
  controlsHidden: boolean; onActivity: (interacting: boolean) => void; surface?: SurfaceControls;
}) {
  const stage = useRef<HTMLDivElement>(null);
  const tap = useRef<{ id: number; point: Point } | null>(null);
  const pointers = useRef(new Map<number, Point>());
  const lastTap = useRef<{ at: number; zone: number; point: Point; recording: string } | null>(null);
  const [view, setView] = useState<View>(originalView);
  const [aspect, setAspect] = useState(16 / 9);

  function size() {
    const { width, height } = stage.current!.getBoundingClientRect();
    const video = videoRef.current!;
    return { width, height, videoWidth: video.videoWidth || 16, videoHeight: video.videoHeight || 9 };
  }

  useEffect(() => {
    const element = stage.current!;
    const video = videoRef.current!;
    const resizeVideo = () => {
      if (video.videoWidth && video.videoHeight) setAspect(video.videoWidth / video.videoHeight);
    };
    const dimensions = () => ({
      width: element.clientWidth, height: element.clientHeight, videoWidth: video.videoWidth || 16, videoHeight: video.videoHeight || 9,
    });
    const observer = new ResizeObserver(() => {
      if (element.clientWidth && element.clientHeight) setView((previous) => clampView(previous, dimensions()));
    });
    observer.observe(element);
    const wheel = (event: WheelEvent) => {
      if (!active || !video.videoWidth) return;
      event.preventDefault();
      lastTap.current = null;
      const rect = element.getBoundingClientRect();
      const anchor = { x: event.clientX - rect.left - rect.width / 2, y: event.clientY - rect.top - rect.height / 2 };
      const amount = event.deltaMode === 1 ? event.deltaY * 16 : event.deltaY;
      setView((previous) => zoomAt(previous, Math.exp(-amount / 500), anchor, dimensions()));
    };
    element.addEventListener('wheel', wheel, { passive: false });
    video.addEventListener('loadedmetadata', resizeVideo);
    return () => {
      observer.disconnect();
      element.removeEventListener('wheel', wheel);
      video.removeEventListener('loadedmetadata', resizeVideo);
    };
  }, [videoRef, active]);

  // Reset on recording changes. A renewed URL keeps the same recording and view.
  const [lastRecording, setLastRecording] = useState(recording);
  if (lastRecording !== recording) {
    setLastRecording(recording);
    setView(originalView);
  }

  function point(event: PointerEvent) {
    const rect = event.currentTarget.getBoundingClientRect();
    return { x: event.clientX - rect.left - rect.width / 2, y: event.clientY - rect.top - rect.height / 2 };
  }

  function start(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || (!active && !immersive)) return;
    const position = point(event);
    if (surface || immersive) tap.current = pointers.current.size === 0 ? { id: event.pointerId, point: position } : null;
    if (pointers.current.size) lastTap.current = null;
    if (!surface && !immersive && event.pointerType === 'mouse' && view.scale <= 1) return;
    surface?.wake();
    pointers.current.set(event.pointerId, position);
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function move(event: PointerEvent) {
    if (event.pointerType === 'mouse') surface?.wake();
    const previous = pointers.current.get(event.pointerId);
    if (!previous) return;
    const before = gesture(pointers.current);
    const position = point(event);
    if (tap.current?.id === event.pointerId && Math.hypot(tap.current.point.x - position.x, tap.current.point.y - position.y) > 8) {
      tap.current = null;
      lastTap.current = null;
    }
    pointers.current.set(event.pointerId, position);
    if (!active || (pointers.current.size === 1 && (view.scale <= 1 || tap.current))) return;
    const after = gesture(pointers.current);
    const dimensions = size();
    setView((current) => before && after && before.span > 0
      ? zoomAt(current, after.span / before.span, before.center, dimensions, after.center)
      : clampView({ ...current, x: current.x + position.x - previous.x, y: current.y + position.y - previous.y }, dimensions));
  }

  function release(event: PointerEvent) {
    if (!pointers.current.has(event.pointerId)) return;
    const tapped = event.type === 'pointerup' && tap.current?.id === event.pointerId;
    tap.current = null;
    pointers.current.delete(event.pointerId);
    if (!tapped) { lastTap.current = null; return; }
    if (!surface) { toggleControls?.(); return; }
    const position = point(event);
    const edge = event.currentTarget.clientWidth * 0.18;
    const zone = position.x < -edge ? -1 : position.x > edge ? 1 : 0;
    const now = performance.now();
    const previous = lastTap.current;
    if (previous?.recording === recording && previous.zone === zone && now - previous.at < 320 &&
      Math.hypot(previous.point.x - position.x, previous.point.y - position.y) < 48) {
      lastTap.current = null;
      if (zone) surface.skip(zone);
    } else {
      lastTap.current = { at: now, zone, point: position, recording };
      if (zone === 0) surface.play();
    }
  }
  const zoom = (factor: number) => setView((current) => zoomAt(current, factor, { x: 0, y: 0 }, size()));

  const picture = <div ref={stage} className="video-stage" aria-label="Video viewport" style={{ aspectRatio: aspect, touchAction: surface || immersive || view.scale > 1 ? 'none' : 'pan-y' }}
      onPointerDown={start} onPointerMove={move} onPointerUp={release} onPointerCancel={release} onLostPointerCapture={release}>
      <video ref={videoRef} preload="none" playsInline disablePictureInPicture aria-label="Match video"
        style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` }} />
      {!active && <p>Choose a video or a note to start.</p>}
    </div>;
  if (surface) return <div className="player-frame">
    {picture}
    <div className="player-controls" data-hidden={controlsHidden} onFocusCapture={() => onActivity(false)}
      onPointerMove={surface.wake} onPointerDown={() => onActivity(true)} onPointerUp={() => onActivity(false)}
      onPointerCancel={() => onActivity(false)} onLostPointerCapture={() => onActivity(false)}>
      {children}
      {view.scale > 1 && <button className="player-icon reset-video-zoom" aria-label="Reset zoom" title="Reset zoom"
        onClick={() => setView(originalView)}>{Number(view.scale.toFixed(1))}×</button>}
    </div>
  </div>;
  return <>
    {picture}
    <div className="video-controls" hidden={controlsHidden} onFocusCapture={() => onActivity(false)} onBlurCapture={() => onActivity(false)}
      onPointerDown={() => onActivity(true)} onPointerUp={() => onActivity(false)} onPointerCancel={() => onActivity(false)}>
      {children}
      <div className="flex flex-wrap items-center gap-2 video-zoom" aria-label="Video zoom">
        <button className="lab-button" type="button" disabled={!active || view.scale <= 1} onClick={() => zoom(1 / 1.25)}>Zoom out</button>
        <button className="lab-button" type="button" disabled={!active || view.scale >= 4} onClick={() => zoom(1.25)}>Zoom in</button>
        <button className="lab-button" type="button" disabled={!active || view.scale <= 1} onClick={() => setView(originalView)}>Reset zoom</button>
        <output className="tabular-nums" aria-label="Video magnification">{Number(view.scale.toFixed(2))}×</output>
      </div>
    </div>
  </>;
});
