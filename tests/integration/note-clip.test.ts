import { readFile } from 'node:fs/promises';
import { BufferSource, EncodedPacketSink, Input, MP4 } from 'mediabunny';
import { expect, it, vi } from 'vitest';
import { clipFilename, prepareNoteClip } from '../../frontend/src/playback/note-clip';

const source = await readFile(new URL('../fixtures/note-clip-avc-aac.mp4', import.meta.url));
const grant = { url: 'https://private.example.test/video?expired', size: source.length, startMs: 4700, endMs: 5600,
  expiresIn: 600, asset: 'fixture' };
const range: typeof fetch = async (_url, init) => {
  const match = /^bytes=(\d+)-(\d+)$/.exec(new Headers(init?.headers).get('Range') ?? '');
  if (!match) throw new Error('The request must use a bounded Range');
  const start = Number(match[1]), end = Number(match[2]);
  return new Response(new Uint8Array(source.subarray(start, end + 1)), {
    status: 206, headers: { 'Content-Range': `bytes ${start}-${end}/${source.length}` },
  });
};

it('renews an expired range grant and copies AVC and AAC packets around the previous keyframe', async () => {
  const authorize = vi.fn().mockResolvedValueOnce(grant).mockResolvedValue({ ...grant, url: 'https://private.example.test/video?fresh' });
  const result = await prepareNoteClip(authorize, new AbortController().signal, () => {}, (url, init) =>
    url === grant.url ? Promise.resolve(new Response(null, { status: 403 })) : range(url, init));
  expect(authorize).toHaveBeenCalledTimes(2);
  expect(result.lead).toBeCloseTo(0.7);
  expect(result.duration).toBeCloseTo(1.6, 1);
  expect(result.fetched).toBeLessThanOrEqual(source.length);
  expect(clipFilename('Róvers / Town', 4700)).toBe('Rovers-Town-note-4700ms.mp4');

  const original = new Input({ formats: [MP4], source: new BufferSource(source) });
  const clip = new Input({ formats: [MP4], source: new BufferSource(await result.blob.arrayBuffer()) });
  try {
    const [video, audio, originalVideo] = await Promise.all([clip.getPrimaryVideoTrack(), clip.getPrimaryAudioTrack(), original.getPrimaryVideoTrack()]);
    expect(await video?.getCodec()).toBe('avc');
    expect(await audio?.getCodec()).toBe('aac');
    expect(await video?.getDisplayWidth()).toBe(128);
    expect(await video?.getDisplayHeight()).toBe(72);
    const before = await new EncodedPacketSink(originalVideo!).getKeyPacket(4);
    const after = await new EncodedPacketSink(video!).getKeyPacket(0);
    expect(before?.timestamp).toBe(4);
    expect(after?.timestamp).toBe(0);
    expect(after?.data).toEqual(before?.data);
    expect(Math.abs(await audio!.getFirstTimestamp() - await video!.getFirstTimestamp())).toBeLessThan(0.05);
  } finally { original.dispose(); clip.dispose(); }
});

it('rejects excessive pre-roll and ignores full or CORS-hidden range responses', async () => {
  const signal = new AbortController().signal;
  await expect(prepareNoteClip(async () => ({ ...grant, startMs: 2800, endMs: 3300 }), signal, () => {}, range))
    .rejects.toThrow('too far from a keyframe');
  const cancel = vi.fn();
  const full = () => Promise.resolve(new Response(new ReadableStream({ cancel })));
  await expect(prepareNoteClip(async () => grant, signal, () => {}, full)).rejects.toThrow('requested video range');
  expect(cancel).toHaveBeenCalled();
  const hiddenRange = () => Promise.resolve(new Response(new Uint8Array(source), { status: 206 }));
  await expect(prepareNoteClip(async () => grant, signal, () => {}, hiddenRange)).rejects.toThrow('CORS');
});

it('cancels an in-flight fetch and rejects a changed recording on renewal', async () => {
  const controller = new AbortController();
  const pending = prepareNoteClip(async () => grant, controller.signal, () => {}, async (_url, init) => {
    controller.abort();
    init!.signal!.throwIfAborted();
    throw new Error('The range request should be aborted');
  });
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  const authorize = vi.fn().mockResolvedValueOnce(grant).mockResolvedValue({ ...grant, asset: 'replacement' });
  await expect(prepareNoteClip(authorize, new AbortController().signal, () => {},
    async () => new Response(null, { status: 403 }))).rejects.toThrow('changed');
});
