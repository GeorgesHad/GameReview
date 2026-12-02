const paths = {
  play: 'M8 5l12 7-12 7z',
  pause: 'M8 5v14m8-14v14',
  sound: 'M3 9h4l5-4v14l-5-4H3zm13-1a6 6 0 0 1 0 8m2-11a10 10 0 0 1 0 14',
  muted: 'M3 9h4l5-4v14l-5-4H3zm13 1 5 5m0-5-5 5',
  fullscreen: 'M9 4H4v5m11-5h5v5M4 15v5h5m11-5v5h-5',
  exit: 'M4 9h5V4m11 5h-5V4M9 20v-5H4m11 5v-5h5',
  previous: 'm15 5-7 7 7 7',
  next: 'm9 5 7 7-7 7',
  back: 'm11 6-6 6 6 6m8-12-6 6 6 6',
  forward: 'm5 6 6 6-6 6m8-12 6 6-6 6',
};

export function PlayerIcon({ name }: { name: keyof typeof paths }) {
  return <svg viewBox="0 0 24 24" aria-hidden="true" fill={name === 'play' ? 'currentColor' : 'none'}
    stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
    <path d={paths[name]} />
  </svg>;
}
