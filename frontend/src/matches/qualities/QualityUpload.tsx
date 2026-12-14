import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { QualityFile, QualityPreset } from '../../../../shared/contracts/matches';
import { recordingQualitiesInput, timestamp } from '../../../../shared/contracts/matches';
import { ApplicationRequestError, applicationApi } from '../../application/api';
import { hashFile } from '../../video-poc/upload';
import { formatBytes } from '../Capacity';
import { directoryPicker, runVideoWorker } from './prepare';
import { compressedQualities, compressionPresets, estimatedSize, outputDimensions, qualityLabels, redundantConversion } from './presets';
import type { SourceVideo } from './presets';
import { transferQuality } from './transfer';

type Prepared = { quality: QualityPreset; file: File; metadata: SourceVideo };
type Job = { kind: 'inspect' | 'prepare' | 'upload'; label: string; fraction: number | null };
type Batch = { id: string; reserved: boolean; completed: Set<QualityPreset> };

export function QualityUpload({ base, available, disabled, refresh }: {
  base: string; available: number; disabled: boolean; refresh: () => void;
}) {
  const [file, setFile] = useState<File>();
  const [source, setSource] = useState<SourceVideo>();
  const [title, setTitle] = useState('');
  const [selected, setSelected] = useState<QualityPreset[]>(['original']);
  const [prepared, setPrepared] = useState<Prepared[]>([]);
  const [job, setJob] = useState<Job>();
  const [batch, setBatch] = useState<Batch>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const active = useRef<AbortController | null>(null);
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => () => active.current?.abort(), []);

  const destination = directoryPicker();
  const canCompress = !!destination && !!source?.canConvert;
  const estimate = source && file ? selected.reduce((total, quality) => total + (quality === 'original' ? file.size : estimatedSize(source, quality)), 0) : 0;
  const actual = prepared.reduce((total, item) => total + item.file.size, 0);
  const ready = prepared.length > 0 && selected.every((quality) => prepared.some((item) => item.quality === quality));

  function begin(kind: Job['kind'], label: string) {
    const controller = new AbortController();
    active.current = controller;
    setJob({ kind, label, fraction: null });
    setError('');
    setNotice('');
    return controller;
  }

  function end(controller: AbortController) {
    if (active.current !== controller) return;
    active.current = null;
    setJob(undefined);
  }

  async function inspect(next: File | undefined) {
    if (active.current) return;
    setFile(next);
    setSource(undefined);
    setSelected(['original']);
    setPrepared([]);
    setBatch(undefined);
    setError('');
    setNotice('');
    if (!next?.size) return;
    const controller = begin('inspect', 'Reading source metadata locally');
    try {
      const { source: metadata } = await runVideoWorker({ type: 'inspect', file: next }, 'source', controller.signal);
      setSource(metadata);
      if (!metadata.canKeepOriginal) setSelected([]);
    } catch (cause) {
      if (!controller.signal.aborted) setError(`Could not read the source video. ${(cause as Error).message}`);
    } finally { end(controller); }
  }

  function toggle(quality: QualityPreset) {
    setSelected((previous) => previous.includes(quality) ? previous.filter((value) => value !== quality) : [...previous, quality]);
    setPrepared((previous) => previous.filter((item) => item.quality !== quality));
    setError('');
    setNotice('');
  }

  async function prepare(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!file || !source || !selected.length || active.current) return;
    if (selected.includes('original') && file.size > available) {
      setError('The unchanged original alone exceeds available application storage. Deselect it or free space.');
      return;
    }
    const controller = begin('prepare', 'Preparing selected versions');
    try {
      const missing = selected.filter((quality) => !prepared.some((item) => item.quality === quality));
      // The picker must open before awaiting anything else so the browser recognises the user gesture.
      const directory = missing.some((quality) => quality !== 'original') ? await destination?.() : undefined;
      for (const quality of missing) {
        controller.signal.throwIfAborted();
        if (quality === 'original') {
          setPrepared((previous) => [...previous, { quality, file, metadata: source }]);
          continue;
        }
        if (!directory) throw new Error('Local file writing is unavailable. Upload a compatible original or convert it externally.');
        const label = `Converting ${qualityLabels[quality]}`;
        setJob({ kind: 'prepare', label, fraction: 0 });
        const output = await runVideoWorker({ type: 'convert', file, directory, quality, source }, 'converted',
          controller.signal, (fraction) => setJob({ kind: 'prepare', label, fraction }));
        setPrepared((previous) => [...previous, { quality, file: output.file, metadata: output.source }]);
      }
    } catch (cause) {
      if (controller.signal.aborted || (cause instanceof DOMException && cause.name === 'AbortError')) {
        setNotice('Preparation cancelled. Completed files are still available in the selected folder.');
      } else setError(`Preparation failed. ${(cause as Error).message}`);
    } finally { end(controller); }
  }

  async function upload() {
    if (!ready || !source || !title.trim() || active.current) return;
    if (!batch && actual > available) {
      setError('The actual prepared files exceed available application storage. Deselect a version or free space.');
      return;
    }
    const controller = begin('upload', 'Checking file identities');
    let current = batch ?? { id: crypto.randomUUID(), reserved: false, completed: new Set<QualityPreset>() };
    // Reuse the batch ID after an interrupted reservation response.
    setBatch(current);
    try {
      const toUpload = prepared.filter((item) => !current.completed.has(item.quality));
      const files = new Map<QualityPreset, QualityFile>();
      for (const { quality, file: version, metadata } of toUpload) {
        const label = `Verifying ${qualityLabels[quality]}`;
        const sha256 = await hashFile(version, controller.signal, (bytes) => setJob({ kind: 'upload', label, fraction: bytes / version.size }));
        files.set(quality, {
          quality, sha256, name: version.name, size: version.size,
          width: metadata.width, height: metadata.height, bitrate: metadata.videoBitrate ??
            (quality === 'original' ? null : compressionPresets[quality].bitrate),
        });
      }
      if (!current.reserved) {
        const body = recordingQualitiesInput.safeParse({ id: current.id, title, durationMs: source.durationMs, files: [...files.values()] });
        if (!body.success) {
          setBatch(undefined);
          throw new Error('The prepared filename, size, duration or title is outside the supported limits.');
        }
        setJob({ kind: 'upload', label: 'Reserving storage for all selected versions', fraction: null });
        await applicationApi(`${base}/qualities`, { method: 'POST', body: JSON.stringify(body.data), signal: controller.signal });
        current = { ...current, reserved: true };
        setBatch(current);
      }
      const failures: string[] = [];
      for (const item of toUpload) {
        try {
          controller.signal.throwIfAborted();
          await transferQuality(base, current.id, item.quality, item.file, files.get(item.quality)!.sha256, controller.signal,
            (label, fraction) => setJob({ kind: 'upload', label: `${qualityLabels[item.quality]} · ${label}`, fraction }));
          current = { ...current, completed: new Set([...current.completed, item.quality]) };
          setBatch(current);
        } catch (cause) {
          if (controller.signal.aborted) throw cause;
          failures.push(`${qualityLabels[item.quality]}: ${(cause as Error).message}`);
        }
      }
      if (failures.length) setError(failures.join(' '));
      else {
        form.current?.reset();
        setFile(undefined);
        setSource(undefined);
        setTitle('');
        setSelected(['original']);
        setPrepared([]);
        setBatch(undefined);
        setNotice('Selected recording versions uploaded and verified.');
      }
    } catch (cause) {
      if (controller.signal.aborted) setNotice('Upload paused. Retry here or reselect each exact file from the recording’s quality list.');
      else {
        if (!current.reserved && cause instanceof ApplicationRequestError && cause.code === 'QUOTA_EXCEEDED') setBatch(undefined);
        setError((cause as Error).message);
      }
    } finally {
      end(controller);
      refresh();
    }
  }

  function startAnother() {
    form.current?.reset();
    setFile(undefined);
    setSource(undefined);
    setTitle('');
    setSelected(['original']);
    setPrepared([]);
    setBatch(undefined);
    setError('');
    setNotice('');
  }

  return <form ref={form} className="space-y-3 border-t border-white/15 pt-4" onSubmit={(event) => void prepare(event)}>
    <h3 className="font-semibold">Add recording</h3>
    <label className="lab-label">Recording title<input className="lab-input" value={title} onChange={(event) => setTitle(event.target.value)}
      disabled={disabled || !!job || !!batch} maxLength={160} placeholder="First half" required /></label>
    <label className="lab-label">Source video<input className="lab-input max-w-full" type="file" accept="video/*,.mp4,.mov,.mkv"
      disabled={disabled || !!job || !!batch} onChange={(event) => void inspect(event.target.files?.[0])} required /></label>
    {source && file && <>
      <p className="text-sm">{source.width} × {source.height} · {source.videoBitrate === null ? 'Video bitrate unavailable'
        : `${(source.videoBitrate / 1_000_000).toFixed(2)} Mbps${source.bitrateEstimated ? ' estimated' : ''}`}
        {source.fps !== null ? ` · ${source.fps.toFixed(1)} fps estimated` : ' · Frame rate unavailable'}
        {' · '}{timestamp(source.durationMs)} · {formatBytes(file.size)}
        {' · '}{source.videoCodec === 'avc' ? 'H.264' : source.videoCodec ?? 'Unknown video codec'}
        {source.hasAudio ? ` / ${source.audioCodec?.toUpperCase() ?? 'unknown audio codec'}` : ' / No audio'}</p>
      {!canCompress && <p className="text-sm">Compression requires a browser with WebCodecs and writable local folder access. Upload a compatible original or use external conversion.</p>}
      {!source.canKeepOriginal && <p className="text-sm">Unchanged uploads require H.264 MP4 with AAC or no audio. Select a compression preset if available.</p>}
      <fieldset className="space-y-1 text-sm" disabled={disabled || !!job || !!batch}>
        <legend className="mb-1 font-semibold">Recording quality</legend>
        <label className="flex gap-2"><input type="checkbox" checked={selected.includes('original')} disabled={!source.canKeepOriginal}
          onChange={() => toggle('original')} /> Original quality ({source.width} × {source.height}) · {formatBytes(file.size)}</label>
        {compressedQualities.map((quality) => {
          const dimensions = outputDimensions(source, quality);
          return <label key={quality} className="flex gap-2">
            <input type="checkbox" checked={selected.includes(quality)} disabled={!canCompress || !dimensions} onChange={() => toggle(quality)} />
            <span>{qualityLabels[quality]} · {compressionPresets[quality].bitrate / 1_000_000} Mbps
              {dimensions ? ` · estimated ${formatBytes(estimatedSize(source, quality))}` : ' · Would upscale'}
              {dimensions && redundantConversion(source, quality) && <small className="block text-[#b9c7bc]">Target bitrate is at least as high as the source. This may use more space without improving quality.</small>}
            </span>
          </label>;
        })}
      </fieldset>
      <p className="text-sm">Combined estimate {formatBytes(estimate)} · {formatBytes(available)} available. Encoded sizes can vary.</p>
      {estimate > available && !batch && <p className="text-sm">The estimate exceeds available storage. The exact sizes are checked before transfer.</p>}
      {!!prepared.length && <div className="space-y-1 text-sm">
        <p className="font-semibold">Prepared versions · {formatBytes(actual)} actual</p>
        <ul>{prepared.map(({ quality, file: version }) => <li key={quality}>{qualityLabels[quality]} · {version.name} · {version.size.toLocaleString()} bytes
          {batch?.completed.has(quality) ? ' · Uploaded' : quality !== 'original' ? ' · Saved locally' : ' · Ready to upload'}</li>)}</ul>
        <p>Keep the exact files for resuming uploads and restoring archived footage.</p>
      </div>}
      {!ready && <button className="lab-button lab-primary" disabled={disabled || !!job || !selected.length}>Prepare selected versions</button>}
      {ready && <button type="button" className="lab-button lab-primary" disabled={disabled || !!job || !title.trim()}
        onClick={() => void upload()}>{batch ? 'Retry unfinished versions' : 'Upload prepared versions'}</button>}
      {batch && !job && <button type="button" className="lab-button ml-2" onClick={startAnother}>Start another recording</button>}
    </>}
    {job && <div role="status" className="space-y-1">
      <p>{job.label}{job.fraction !== null && ` · ${Math.round(job.fraction * 100)}%`}</p>
      <progress className="block w-full" max={1} value={job.fraction ?? undefined} aria-label={job.label} />
      <button type="button" className="lab-button" onClick={() => active.current?.abort()}>{job.kind === 'upload' ? 'Pause upload' : 'Cancel preparation'}</button>
    </div>}
    {notice && <p role="status">{notice}</p>}
    {error && <p role="alert" className="lab-error">{error}</p>}
  </form>;
}
