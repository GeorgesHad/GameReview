import type { SignedVideoUrl } from '../../../shared/contracts/video-poc';

export type Clip = { recording: string; start: number; end?: number };
export type PlayerState = {
  time: number; duration: number; pending: boolean; playing: boolean; wantsPlayback: boolean;
  message: string; error: string; denied: boolean;
};
export const initialPlayer: PlayerState = {
  time: 0, duration: 0, pending: false, playing: false, wantsPlayback: false, message: '', error: '', denied: false,
};

type Grant = { url: string; expiresAt: number };

export class PlaybackSession {
  private readonly grants = new Map<string, Grant>();
  private state = initialPlayer;
  private load = new AbortController();
  private clip: Clip | undefined;
  private source: string | undefined;
  private sourceUrl: string | undefined;
  private desired = false;
  private ready = false;
  private resumeOnRetry = true;
  private recovering = false;
  private finished = false;
  private frame: number | undefined;
  private playAttempt = 0;

  constructor(
    private readonly video: HTMLVideoElement,
    private readonly authorize: (recording: string, signal: AbortSignal) => Promise<SignedVideoUrl>,
    private readonly publish: (state: PlayerState) => void,
    private readonly finish: () => void,
    private readonly options: { local?: boolean } = {},
  ) {}

  private update(patch: Partial<PlayerState>) {
    this.state = { ...this.state, ...patch, wantsPlayback: this.desired };
    this.publish(this.state);
  }

  private unload() {
    this.video.pause();
    if (this.frame !== undefined) this.video.cancelVideoFrameCallback?.(this.frame);
    this.frame = undefined;
    this.source = undefined;
    this.sourceUrl = undefined;
    this.video.preload = 'none';
    if (this.video.hasAttribute('src')) {
      this.video.removeAttribute('src');
      this.video.load();
    }
  }

  close() {
    this.load.abort();
    this.desired = false;
    this.ready = false;
    this.unload();
    this.grants.clear();
  }

  open(clip: Clip, play = true) {
    this.recovering = false;
    void this.position(clip, clip.start, play);
  }

  private expired(grant?: Grant) {
    return !grant || grant.expiresAt <= Date.now();
  }

  private async position(clip: Clip, at: number, play: boolean, renew = false) {
    this.load.abort();
    const controller = new AbortController();
    this.load = controller;
    const { signal } = controller;
    this.clip = clip;
    this.desired = play;
    this.ready = false;
    this.finished = false;
    const previous = this.grants.get(clip.recording);
    const reuse = this.source === clip.recording && previous?.url === this.sourceUrl &&
      !renew && !this.expired(previous) && this.video.readyState >= 1 && !this.video.error;
    if (reuse) this.video.pause();
    else this.unload();
    this.update({ ...initialPlayer, time: at, pending: true, message: 'Loading video…' });

    try {
      let grant = previous;
      if (renew || this.expired(grant)) {
        const requestedAt = Date.now();
        const result = await this.authorize(clip.recording, signal);
        if (signal.aborted) return;
        grant = { url: result.url, expiresAt: requestedAt + result.expiresIn * 1000 };
        this.grants.set(clip.recording, grant);
      }
      if (signal.aborted || !grant) return;

      const media = this.video;
      const rate = media.defaultPlaybackRate;
      const on = (event: string, listener: EventListener) => media.addEventListener(event, listener, { signal });
      let target: number | undefined;

      const positioned = () => {
        if (signal.aborted || this.ready || media.readyState < 1 || media.seeking || target === undefined ||
          Math.abs(media.currentTime - target) > 0.1) return;
        this.ready = true;
        this.recovering = false;
        this.update({ pending: false, time: media.currentTime, duration: media.duration, message: '' });
        if (this.desired) void this.play();
      };
      const metadata = () => {
        if (signal.aborted || target !== undefined || !Number.isFinite(media.duration) || media.duration <= 0) return;
        media.playbackRate = rate;
        target = Math.min(at, this.end(clip));
        if (target >= this.end(clip) && this.desired && clip.end !== undefined) {
          this.fail('This highlight starts beyond the playable video.', false);
          return;
        }
        if (Math.abs(media.currentTime - target) > 0.005) media.currentTime = target;
        positioned();
      };

      on('loadedmetadata', metadata);
      on('seeked', () => { positioned(); this.checkPosition(); });
      on('playing', () => {
        if (!this.desired || !this.ready) { media.pause(); return; }
        this.recovering = false;
        this.update({ playing: true, pending: false, message: '' });
        this.watchFrames();
      });
      on('pause', () => {
        if (this.ready && media.paused) this.update({ playing: false });
      });
      on('waiting', () => {
        if (this.desired && !this.recoverExpired()) this.update({ pending: true, message: 'Buffering…' });
      });
      on('timeupdate', () => this.checkPosition());
      on('ended', () => {
        if (this.ready && media.ended) this.complete();
      });
      on('error', () => {
        if (media.error && !this.recoverExpired()) this.fail(this.options.local ? 'This browser could not play the selected video. Try an H.264 MP4 with AAC or no audio.'
          : 'The video could not play. Check your connection and try again.', false);
      });

      if (reuse) metadata();
      else {
        this.source = clip.recording;
        this.sourceUrl = grant.url;
        media.preload = 'metadata';
        // Put the initial position in the media URL so a compatible browser can seek as soon as it reads metadata.
        media.src = at > 0 && !this.options.local ? `${grant.url}#t=${at}` : grant.url;
        media.load();
      }
    } catch (cause) {
      if (signal.aborted) return;
      const status = (cause as { status?: number })?.status;
      const denied = status === 401 || status === 403 || status === 404;
      this.fail(denied ? 'This video is no longer available to you.' : 'Could not open this video. Try again.', denied);
    }
  }

  private fail(error: string, denied: boolean) {
    this.resumeOnRetry = this.desired;
    this.load.abort();
    this.desired = false;
    this.ready = false;
    this.unload();
    this.update({ error, denied, pending: false, playing: false, message: '' });
  }

  private end(clip: Clip) {
    return Math.min(this.video.duration, clip.end ?? Infinity);
  }

  private checkPosition() {
    const clip = this.clip;
    if (!clip || !this.ready || this.video.seeking || this.finished) return;
    const time = this.video.currentTime;
    if (this.desired && clip.end !== undefined && time >= this.end(clip)) {
      this.complete();
      return;
    }
    if (Math.abs(time - this.state.time) >= 0.2 || this.video.paused) this.update({ time });
  }

  private watchFrames() {
    if (this.frame !== undefined || !this.video.requestVideoFrameCallback) return;
    this.frame = this.video.requestVideoFrameCallback(() => {
      this.frame = undefined;
      this.checkPosition();
      if (this.desired && this.ready && !this.video.paused) this.watchFrames();
    });
  }

  private complete() {
    if (this.finished || !this.desired || !this.clip) return;
    this.finished = true;
    this.desired = false;
    this.video.pause();
    const end = this.end(this.clip);
    if (this.clip.end !== undefined && this.video.currentTime > end) this.video.currentTime = end;
    this.update({ playing: false, pending: false, message: '', time: end });
    this.finish();
  }

  private recoverExpired() {
    if (!this.clip || this.recovering || !this.expired(this.grants.get(this.clip.recording))) return false;
    this.recovering = true;
    const position = this.ready ? this.video.currentTime : this.state.time;
    void this.position(this.clip, position, this.desired, true);
    return true;
  }

  private async play() {
    const signal = this.load.signal;
    const attempt = ++this.playAttempt;
    try { await this.video.play(); }
    catch {
      if (signal.aborted || !this.desired || attempt !== this.playAttempt) return;
      this.desired = false;
      this.update({ playing: false, pending: false, message: 'Press Play to start the video.' });
    }
  }

  toggle() {
    if (!this.clip || this.state.error) return;
    if (this.desired) {
      this.desired = false;
      this.video.pause();
      this.update({ playing: false, ...(this.ready && { pending: false, message: '' }) });
      return;
    }
    if (this.finished) {
      this.open(this.clip);
      return;
    }
    this.desired = true;
    this.update({});
    if (this.ready && !this.recoverExpired()) void this.play();
  }

  seek(seconds: number) {
    if (!this.ready || !this.clip || this.state.error) return;
    const time = Math.min(this.end(this.clip), Math.max(this.clip.end === undefined ? 0 : this.clip.start, seconds));
    this.finished = false;
    if (this.expired(this.grants.get(this.clip.recording))) {
      void this.position(this.clip, time, this.desired, true);
    } else {
      this.video.currentTime = time;
      this.update({ time });
    }
  }

  retry() {
    if (!this.clip || this.state.denied) return;
    this.recovering = false;
    void this.position(this.clip, this.state.time, this.resumeOnRetry, true);
  }

  get wantsPlayback() { return this.desired; }
}
