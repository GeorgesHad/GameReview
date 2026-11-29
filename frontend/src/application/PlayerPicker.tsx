import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import type { Page, PlayerOption } from '../../../shared/contracts/accounts';
import { applicationApi } from './api';

function searchPath(base: string, query: string, after?: string) {
  const params = new URLSearchParams({ q: query });
  if (after) params.set('after', after);
  return `${base}/available-players?${params}`;
}

export function PlayerPicker({ base, close, assigned }: { base: string; close: () => void; assigned: () => void }) {
  const [query, setQuery] = useState('');
  const [page, setPage] = useState<Page<PlayerOption> | null>(null);
  const [error, setError] = useState('');
  const [working, setWorking] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    applicationApi<Page<PlayerOption>>(searchPath(base, query), { signal: controller.signal })
      .then((value) => { if (!controller.signal.aborted) setPage(value); })
      .catch((cause: Error) => { if (!controller.signal.aborted) setError(cause.message); });
    return () => controller.abort();
  }, [base, query]);

  function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const value = String(new FormData(event.currentTarget).get('query') ?? '').trim();
    if (value === query) return;
    setPage(null); setError(''); setQuery(value);
  }

  async function add(memberId: string) {
    setWorking(true); setError('');
    try {
      await applicationApi(`${base}/existing-player`, { method: 'POST', body: JSON.stringify({ memberId }) });
      assigned();
    } catch (cause) { setError((cause as Error).message); }
    finally { setWorking(false); }
  }

  async function more() {
    if (!page?.next) return;
    setWorking(true); setError('');
    try {
      const result = await applicationApi<Page<PlayerOption>>(searchPath(base, query, page.next));
      setPage({ members: [...page.members, ...result.members], next: result.next });
    } catch (cause) { setError((cause as Error).message); }
    finally { setWorking(false); }
  }

  return <section className="space-y-3 rounded-xl border border-emerald-100/20 p-4" aria-label="Add existing player">
    <form className="flex flex-wrap items-end gap-3" onSubmit={search}>
      <label className="lab-label">Find a team player<input className="lab-input" name="query" placeholder="Name or username" maxLength={120} /></label>
      <button className="lab-button" disabled={working}>Search players</button>
      <button type="button" className="lab-button" onClick={close} disabled={working}>Cancel</button>
    </form>
    {error && <p role="alert" className="lab-error">{error}</p>}
    {!page && !error && <p role="status">Loading available players…</p>}
    {page?.members.length === 0 && <p>No available players match.</p>}
    <ul className="divide-y divide-emerald-100/15">{page?.members.map((player) => <li className="flex flex-wrap items-center justify-between gap-3 py-2" key={player.id}>
      <span>{player.displayName}{player.username && <small className="ml-2 text-[#b9c7bc]">@{player.username}</small>}</span>
      <button type="button" className="lab-button" disabled={working} aria-label={`Add ${player.displayName}`} onClick={() => void add(player.id)}>Add</button>
    </li>)}</ul>
    {page?.next && <button className="lab-button" disabled={working} onClick={() => void more()}>Load more players</button>}
  </section>;
}
