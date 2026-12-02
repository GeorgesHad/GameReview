import { useRef, useState } from 'react';
import type { RecordingShare as Grant } from '../../../shared/contracts/matches';
import { send } from './api';

export function RecordingShare({ path }: { path: string }) {
  const [grant, setGrant] = useState<Grant>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const link = useRef<HTMLInputElement>(null);

  async function generate() {
    setBusy(true); setError(''); setMessage('');
    try { setGrant(await send<Grant>(`${path}/share`, 'POST')); }
    catch (cause) { setError((cause as Error).message); }
    finally { setBusy(false); }
  }

  async function copy() {
    if (!grant) return;
    try {
      await navigator.clipboard.writeText(grant.url);
      setMessage('Download link copied.');
    } catch {
      link.current?.focus();
      link.current?.select();
      setMessage('Link selected. Copy it to share.');
    }
  }

  return <details className="space-y-2">
    <summary className="lab-link cursor-pointer">Share recording</summary>
    <p className="text-sm">Anyone with the link can open and save the original video for seven days, while the recording remains in storage.
      Issued links can’t be revoked individually. The recording’s retention schedule still applies.</p>
    <button className="lab-button" disabled={busy} onClick={() => void generate()}>{busy ? 'Generating…' : 'Generate download link'}</button>
    {grant && <div className="space-y-2">
      <label className="lab-label">Download link<input ref={link} readOnly value={grant.url} className="lab-input w-full" /></label>
      <div className="flex flex-wrap items-center gap-2">
        <button className="lab-button" onClick={() => void copy()}>Copy link</button>
        <p className="text-sm">Expires <time dateTime={grant.expiresAt}>{new Date(grant.expiresAt).toLocaleString()}</time></p>
      </div>
    </div>}
    {error && <p role="alert" className="lab-error">{error}</p>}
    {message && <p role="status" className="text-sm">{message}</p>}
  </details>;
}
