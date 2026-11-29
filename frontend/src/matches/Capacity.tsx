import { useState } from 'react';
import type { StorageBreakdown, StorageTotals } from '../../../shared/contracts/matches';
import { applicationApi } from '../application/api';
import { matchHref } from './navigation';

export function formatBytes(size: number) {
  const units = size >= 1_000_000_000 ? 'GB' : 'MB';
  return `${new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(size / (units === 'GB' ? 1_000_000_000 : 1_000_000))} ${units}`;
}

export function Capacity({ storage }: { storage: StorageTotals }) {
  const cleanup = storage.cleanup ?? 0;
  return <div className="space-y-1 text-sm text-[#b9c7bc]">
    <p>App storage budget · {formatBytes(storage.limit)}</p>
    <p>{formatBytes(storage.used)} in videos · {formatBytes(storage.reserved)} reserved for uploads · {formatBytes(cleanup)} awaiting cleanup · {formatBytes(Math.max(0, storage.limit - storage.used - storage.reserved - cleanup))} available</p>
  </div>;
}

export function StorageDetails({ path, team, category }: { path: string; team: string; category: string }) {
  const [details, setDetails] = useState<StorageBreakdown>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  async function load() {
    setLoading(true);
    setError('');
    try { setDetails(await applicationApi<StorageBreakdown>(path)); }
    catch (cause) { setError((cause as Error).message); }
    finally { setLoading(false); }
  }

  return <details className="space-y-3" onToggle={(event) => { if (event.currentTarget.open && !details && !loading) void load(); }}>
    <summary className="lab-link cursor-pointer">Storage by category and match</summary>
    {loading && <p role="status">Checking storage…</p>}
    {error && <><p className="lab-error" role="alert">{error}</p><button className="lab-button" onClick={() => void load()}>Retry</button></>}
    {details && <div className="space-y-2">
      <p><strong>{details.team.name}</strong> · {formatBytes(details.team.bytes)} across your accessible categories</p>
      <ul>{details.categories.map((item) => <li key={item.id}>{item.name} · {formatBytes(item.bytes)}</li>)}</ul>
      <h3 className="font-semibold">Largest matches in this category</h3>
      {details.matches.length ? <ul>{details.matches.map((item) => <li key={item.id}><a className="lab-link"
        href={matchHref(item.id, team, category)}>{item.name}</a> · {formatBytes(item.bytes)}</li>)}</ul> : <p>No footage is using storage here.</p>}
    </div>}
  </details>;
}
