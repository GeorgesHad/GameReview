import { useEffect, useEffectEvent } from 'react';
import { presets } from './model';
import type { StudioTransport } from './StudioVideo';

export function useStudioShortcuts(active: boolean, transport: () => StudioTransport | null, capture: (seconds: number) => void, bookmark: () => void) {
  const handle = useEffectEvent((event: KeyboardEvent) => {
    const target = event.target instanceof HTMLElement ? event.target : null;
    if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.altKey
      || target?.closest('input, textarea, select, [contenteditable], dialog')) return;
    const key = event.key.toLowerCase();
    const preset = presets.find((item) => item.key === key);
    if (preset || key === 'n' || key === 'b') {
      event.preventDefault();
      if (!event.repeat) {
        if (key === 'b') bookmark();
        else capture(preset?.seconds ?? 10);
      }
      return;
    }
    const media = transport();
    if (!media) return;
    if (key === ' ' && !target?.closest('button, a, summary')) {
      event.preventDefault();
      if (!event.repeat) media.toggle();
    } else if (key === 'arrowleft' || key === 'arrowright') {
      event.preventDefault();
      media.seekBy((key === 'arrowleft' ? -1 : 1) * (event.shiftKey ? 15 : 5));
    } else if (key === '+' || key === '=' || key === '-' || key === '−') {
      event.preventDefault();
      media.changeSpeed(key === '+' || key === '=' ? 1 : -1);
    }
  });
  useEffect(() => {
    if (!active) return;
    const listener = (event: KeyboardEvent) => handle(event);
    window.addEventListener('keydown', listener);
    return () => window.removeEventListener('keydown', listener);
  }, [active]);
}
