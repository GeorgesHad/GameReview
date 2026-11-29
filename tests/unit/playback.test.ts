import { afterEach, expect, it, vi } from 'vitest';
import type { SignedVideoUrl } from '../../shared/contracts/video-poc';
import { PlaybackSession, initialPlayer } from '../../frontend/src/playback/session';
import { clampView, originalView, zoomAt } from '../../frontend/src/playback/zoom';

class Video extends EventTarget {
  duration = 120;
  currentTime = 0;
  paused = true;
  ended = false;
  seeking = false;
  readyState = 0;
  preload = 'none';
  playbackRate = 1;
  defaultPlaybackRate = 1;
  src = '';
  error: object | null = null;
  hasAttribute() { return !!this.src; }
  removeAttribute() { this.src = ''; }
  load() { this.readyState = 0; this.error = null; this.currentTime = 0; }
  pause() { this.paused = true; this.emit('pause'); }
  async play() { this.paused = false; this.emit('playing'); }
  emit(name: string) { this.dispatchEvent(new Event(name)); }
  metadata() { this.readyState = 1; this.emit('loadedmetadata'); }
  advance(position: number) { this.currentTime = position; this.emit('timeupdate'); }
}

const a = { recording: 'a', start: 90, end: 92 };
const b = { recording: 'b', start: 12, end: 14 };
const delay = () => Promise.resolve();
type Authorize = (id: string, signal: AbortSignal) => Promise<SignedVideoUrl>;
function setup(authorize = vi.fn<Authorize>(async (id) => ({ url: `https://fixture.test/${id}`, expiresIn: 1800 }))) {
  const video = new Video();
  let state = initialPlayer;
  const finish = vi.fn();
  const session = new PlaybackSession(video as unknown as HTMLVideoElement, authorize, (value) => { state = value; }, finish);
  return { video, authorize, finish, session, state: () => state };
}
afterEach(() => vi.useRealTimers());

it('seeks directly to a highlight, pauses at its end, and reuses the grant when replaying or changing a clip', async () => {
  const { video, session, authorize, finish } = setup();
  expect(video.src).toBe('');
  session.open(a);
  await delay();
  expect(video.src).toBe('https://fixture.test/a#t=90');
  video.metadata();
  expect(video.currentTime).toBe(90);
  expect(video.paused).toBe(false);
  video.advance(92.05);
  expect(video.paused).toBe(true);
  expect(video.currentTime).toBe(92);
  expect(finish).toHaveBeenCalledTimes(1);
  session.open({ ...a, start: 91 });
  expect(video.currentTime).toBe(91);
  expect(authorize).toHaveBeenCalledTimes(1);
});

it('discards stale authorizations and seeks when a selection is superseded or closed', async () => {
  const fetches = new Map<string, (value: { url: string; expiresIn: number }) => void>();
  const authorize = vi.fn<Authorize>((id) => new Promise<SignedVideoUrl>((resolve) => fetches.set(id, resolve)));
  const { video, session } = setup(authorize);
  session.open(a);
  session.open(b);
  expect(authorize.mock.calls[0]?.[1].aborted).toBe(true);
  fetches.get('b')!({ url: 'https://fixture.test/b', expiresIn: 1800 });
  await delay();
  fetches.get('a')!({ url: 'https://fixture.test/a', expiresIn: 1800 });
  await delay();
  expect(video.src).toContain('/b#t=12');
  session.toggle();
  video.metadata();
  expect(video.paused).toBe(true);
  expect(video.currentTime).toBe(12);
  session.close();
  video.advance(14);
  expect(video.src).toBe('');
  expect(video.paused).toBe(true);
});

it('renews during playback and a long pause, preserves the position and rate, and stops on denied renewal', async () => {
  vi.useFakeTimers();
  const { video, session, authorize, state } = setup();
  session.open(a);
  await delay();
  video.metadata();
  video.defaultPlaybackRate = 1.5;
  video.advance(90.5);
  vi.setSystemTime(Date.now() + 1801_000);
  video.emit('waiting');
  await delay();
  expect(video.src).toContain('#t=90.5');
  video.metadata();
  expect(video.playbackRate).toBe(1.5);
  expect(video.paused).toBe(false);
  session.toggle();
  vi.setSystemTime(Date.now() + 1801_000);
  session.seek(91);
  await delay();
  video.metadata();
  expect(video.currentTime).toBe(91);
  expect(video.paused).toBe(true);
  vi.setSystemTime(Date.now() + 1801_000);
  authorize.mockRejectedValueOnce(Object.assign(new Error('no access'), { status: 403 }));
  session.toggle();
  await delay();
  expect(state().denied).toBe(true);
  expect(video.src).toBe('');
  session.retry();
  expect(authorize).toHaveBeenCalledTimes(4);
});

it('allows unrestricted full recording seeking after opening a note position', async () => {
  const { video, session } = setup();
  session.open({ recording: 'a', start: 90 });
  await delay();
  video.metadata();
  session.seek(15);
  expect(video.currentTime).toBe(15);
});

it('keeps the zoom anchor and limits panning to the scaled, aspect-fitted picture', () => {
  const size = { width: 320, height: 240, videoWidth: 1600, videoHeight: 900 };
  expect(zoomAt(originalView, 2, { x: 50, y: 0 }, size)).toEqual({ scale: 2, x: -50, y: 0 });
  expect(clampView({ scale: 10, x: -9000, y: 9000 }, size)).toEqual({ scale: 4, x: -480, y: 240 });
  expect(clampView({ scale: 0.5, x: 12, y: -50 }, size)).toEqual(originalView);
});

it('ignores a rejected play attempt when a newer resume is already in progress', async () => {
  const { video, session, state } = setup();
  let rejectFirst: (reason: unknown) => void = () => {};
  const pendingPlay = new Promise<void>((_resolve, reject) => { rejectFirst = reject; });
  const play = video.play.bind(video);
  vi.spyOn(video, 'play').mockImplementationOnce(() => pendingPlay).mockImplementation(play);
  session.open(a);
  await delay();
  video.metadata();
  session.toggle();
  session.toggle();
  rejectFirst(new DOMException('Previous play was interrupted', 'AbortError'));
  await delay();
  expect(state().playing).toBe(true);
  expect(state().message).toBe('');
});
