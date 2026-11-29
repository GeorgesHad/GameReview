export type Point = { x: number; y: number };
export type View = Point & { scale: number };
export type Dimensions = { width: number; height: number; videoWidth: number; videoHeight: number };
export const originalView: View = { scale: 1, x: 0, y: 0 };

export function clampView(view: View, size: Dimensions): View {
  const scale = Math.max(1, Math.min(4, view.scale));
  if (scale === 1) return originalView;
  const fit = Math.min(size.width / size.videoWidth, size.height / size.videoHeight);
  const x = Math.max(0, (size.videoWidth * fit * scale - size.width) / 2);
  const y = Math.max(0, (size.videoHeight * fit * scale - size.height) / 2);
  return { scale, x: Math.max(-x, Math.min(x, view.x)), y: Math.max(-y, Math.min(y, view.y)) };
}

export function zoomAt(view: View, factor: number, anchor: Point, size: Dimensions, destination = anchor): View {
  const scale = Math.max(1, Math.min(4, view.scale * factor));
  const ratio = scale / view.scale;
  return clampView({ scale, x: destination.x - (anchor.x - view.x) * ratio, y: destination.y - (anchor.y - view.y) * ratio }, size);
}
