import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import type { MatchDetail, MatchMetadata, MatchSummary, Page, RetentionDays, StorageTotals } from '../../../shared/contracts/matches';
import { applicationApi, ApplicationRequestError } from '../application/api';
import { FilterDisclosure } from '../application/FilterDisclosure';
import { RecordingPanel } from './RecordingPanel';
import { AnalysisPanel } from './AnalysisPanel';
import { send } from './api';
import { PlayerReview } from './PlayerReview';
import { Capacity, StorageDetails } from './Capacity';
import { matchHref, unavailableMatchList } from './navigation';

export function MatchWorkspace({ team, category, categoryName, staff, matchId, userId, restored, notice }: {
  team: string; category: string; categoryName: string; staff: boolean; matchId: string | undefined; userId: string; restored: boolean; notice: boolean;
}) {
  const base = `/teams/${team}/categories/${category}/matches`;
  return matchId
    ? <MatchDetails path={`${base}/${encodeURIComponent(matchId)}`} href={matchHref(matchId, team, category)}
      staff={staff} team={team} category={category} userId={userId} restored={restored} />
    : <MatchList base={base} team={team} category={category} categoryName={categoryName} staff={staff} notice={notice} />;
}

function MatchList({ base, team, category, categoryName, staff, notice }: {
  base: string; team: string; category: string; categoryName: string; staff: boolean; notice: boolean;
}) {
  const [archived, setArchived] = useState(() => staff && new URLSearchParams(window.location.search).get('archived') === 'true');
  const [search, setSearch] = useState('');
  const query = new URLSearchParams(archived ? { archived: 'true', search } : {});
  const listPath = query.size ? `${base}?${query}` : base;
  const [page, setPage] = useState<Page<MatchSummary>>();
  const [storage, setStorage] = useState<StorageTotals>();
  const [error, setError] = useState('');
  const [loadingMore, setLoadingMore] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    const failed = (cause: Error) => { if (!controller.signal.aborted) setError(cause.message); };
    void applicationApi<Page<MatchSummary>>(listPath, { signal: controller.signal }).then(setPage).catch(failed);
    return () => controller.abort();
  }, [listPath]);

  useEffect(() => {
    const controller = new AbortController();
    const failed = (cause: Error) => { if (!controller.signal.aborted) setError(cause.message); };
    if (staff) void applicationApi<StorageTotals>(`${base}/storage`, { signal: controller.signal }).then(setStorage).catch(failed);
    return () => controller.abort();
  }, [base, staff]);

  async function next(after: string) {
    setLoadingMore(true);
    try {
      const result = await applicationApi<Page<MatchSummary>>(`${listPath}${query.size ? '&' : '?'}after=${after}`);
      setPage((current) => ({ items: [...(current?.items ?? []), ...result.items], next: result.next }));
    } catch (cause) { setError((cause as Error).message); }
    finally { setLoadingMore(false); }
  }

  function showArchive(value: boolean) {
    if (archived === value) return;
    setPage(undefined);
    setError('');
    setArchived(value);
  }

  const action = staff ? 'Manage match' : 'Review match';
  return <section className="lab-panel space-y-4">
    <h2 className="text-xl font-semibold">{staff ? archived ? 'Archived matches' : 'Matches' : 'Match review'}</h2>
    {notice && <p role="status">The previously open match is no longer available.</p>}
    {storage && <Capacity storage={storage} />}
    {staff && <div className="flex flex-wrap gap-2">
      <button className="lab-button" aria-pressed={!archived} disabled={loadingMore} onClick={() => showArchive(false)}>Current matches</button>
      <button className="lab-button" aria-pressed={archived} disabled={loadingMore} onClick={() => showArchive(true)}>Archived matches</button>
    </div>}
    {staff && <StorageDetails path={`${base}/storage/breakdown`} team={team} category={category} />}
    {archived && <FilterDisclosure label="Search archived matches" active={Number(!!search)}><form className="flex flex-wrap items-end gap-2" onSubmit={(event) => {
      event.preventDefault();
      const term = String(new FormData(event.currentTarget).get('search') ?? '').trim();
      if (term !== search) { setPage(undefined); setError(''); setSearch(term); }
    }}>
      <label className="lab-label">Find archived matches<input className="lab-input" name="search" maxLength={120} defaultValue={search} /></label>
      <button className="lab-button" disabled={loadingMore}>Search</button>
    </form></FilterDisclosure>}
    {error && <p className="lab-error" role="alert">{error}</p>}
    {!page ? !error && <p role="status">Loading matches…</p> : page.items.length ? <ul className="grid gap-3 lg:grid-cols-2">
      {page.items.map((item) => <li key={item.id}>
        <a className="match-card" href={matchHref(item.id, team, category)} aria-label={`${action} · ${item.opponent}`}>
          <span className="match-pitch" aria-hidden="true"><span /></span>
          <span className="min-w-0 space-y-1">
            <span className="block break-words text-lg font-semibold">{item.opponent}</span>
            <span className="block text-sm text-[#b9c7bc]"><time dateTime={item.date}>{item.date}</time> · {categoryName}{item.venue && ` · ${item.venue}`}</span>
            {(item.result || item.competition || staff) && <span className="block text-sm">
              {[item.result, item.competition, staff && matchStatus(item)].filter(Boolean).join(' · ')}
            </span>}
          </span>
          <span className="match-card-action">{action} <span aria-hidden="true">›</span></span>
        </a>
      </li>)}
    </ul> : <p>{archived ? 'No archived matches found.' : staff ? 'No matches in this category.' : 'No published matches in this category.'}</p>}
    {page?.next && <button className="lab-button" disabled={loadingMore} onClick={() => void next(page.next!)}>More matches</button>}
    {staff && !archived && <details><summary className="lab-link cursor-pointer">Create match</summary>
      <MatchForm submit={async (value) => {
        const created = await send<MatchSummary>(base, 'POST', value);
        window.location.assign(matchHref(created.id, team, category));
      }} />
    </details>}
  </section>;
}

function MatchDetails({ path, href, staff, team, category, userId, restored }: {
  path: string; href: string; staff: boolean; team: string; category: string; userId: string; restored: boolean;
}) {
  const [match, setMatch] = useState<MatchDetail>();
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const [retentionDays, setRetentionDays] = useState<RetentionDays>(null);
  const refresh = () => setRevision((value) => value + 1);

  useEffect(() => {
    const controller = new AbortController();
    void applicationApi<MatchDetail>(path, { signal: controller.signal }).then((detail) => {
      if (controller.signal.aborted) return;
      window.history.replaceState({ ...window.history.state, openedMatch: { userId, href } }, '', href);
      setMatch(detail);
    }).catch((cause: Error) => {
      if (controller.signal.aborted) return;
      if (restored && revision === 0 && cause instanceof ApplicationRequestError && cause.status === 404 && cause.code === 'MATCH_NOT_FOUND') {
        window.location.replace(unavailableMatchList);
      } else setError(cause.message);
    });
    return () => controller.abort();
  }, [path, href, team, category, userId, restored, revision]);

  async function publication(action: 'publish' | 'unpublish') {
    setBusy(true);
    setError('');
    setMessage('');
    try {
      await send(`${path}/${action}`, 'POST', action === 'publish' ? { retentionDays } : undefined);
      setMessage(action === 'publish' ? 'Match published.' : 'Match unpublished.');
      refresh();
    } catch (cause) { setError((cause as Error).message); }
    finally { setBusy(false); }
  }

  async function availability() {
    setBusy(true);
    setError('');
    try {
      await send(`${path}/retention`, 'PATCH', { retentionDays });
      setMessage('Availability updated.');
      refresh();
    } catch (cause) { setError((cause as Error).message); }
    finally { setBusy(false); }
  }

  async function archive(action: 'archive' | 'archive/retry' | 'restore/cancel') {
    if (action !== 'archive/retry' && !window.confirm(action === 'archive'
      ? 'Archive this match and remove its videos? Keep the exact original files if you want to restore it. Match details and notes will be retained.'
      : 'Cancel restoration and remove uploaded footage? Match details and notes will be retained.')) return;
    setBusy(true);
    setError('');
    setMessage('Removing footage…');
    try {
      let result = await send<{ pending: boolean; progress: boolean }>(`${path}/${action}`, 'POST', { confirm: true, ...(action !== 'archive/retry' && { version: match?.version }) });
      while (result.pending && result.progress) {
        result = await send(`${path}/archive/retry`, 'POST', { confirm: true });
      }
      setMessage(result.pending ? 'Cleanup pending. You can retry or let scheduled cleanup continue.' : 'Match archived. Details and notes were kept.');
    } catch (cause) { setError((cause as Error).message); setMessage(''); }
    finally { setBusy(false); refresh(); }
  }

  async function remove() {
    if (!window.confirm(`Permanently delete ${match?.opponent ?? 'this match'}, all its recordings and all analysis notes?`)) return;
    setBusy(true);
    setError('');
    setMessage('Cleaning up recordings and analysis…');
    try {
      let result: { pending: true } | undefined;
      do { result = await send<{ pending: true } | undefined>(path, 'DELETE', { confirm: true }); } while (result?.pending);
      window.location.assign('/app');
    } catch (cause) {
      setError((cause as Error).message);
      setMessage('');
      refresh();
    } finally { setBusy(false); }
  }

  return <>
    <section className="lab-panel space-y-4">
      <a className="lab-link" href={match?.status === 'archived' && staff ? '/app?archived=true' : '/app'}>Back to matches</a>
      {error && <p className="lab-error" role="alert">{error}</p>}
      {message && <p role="status">{message}</p>}
      {!match ? !error && <p role="status">Loading match…</p> : <>
        <h2 className="text-2xl font-semibold break-words">{match.opponent}</h2>
        <p>{[match.date, match.competition, match.venue, match.result, staff && matchStatus(match)].filter(Boolean).join(' · ')}</p>
        {staff && <>
          {match.expiresAt && <p>Scheduled archive · {new Date(match.expiresAt).toLocaleString(undefined, {
            dateStyle: 'medium', timeStyle: 'short',
          })} (local time)</p>}
          {!match.deleting && !match.archiving && (match.status !== 'archived' || readyToPublish(match)) && <div className="flex flex-wrap items-end gap-2">
            <label className="lab-label">Availability
              <select className="lab-input" value={retentionDays ?? ''} onChange={(event) => {
                const value = event.target.value;
                setRetentionDays(value === '7' ? 7 : value === '14' ? 14 : value === '30' ? 30 : null);
              }}>
                <option value="">Until manually archived</option><option value="7">7 days</option>
                <option value="14">14 days</option><option value="30">30 days</option>
              </select>
            </label>
            {match.status === 'published' ? <>
              <button className="lab-button" disabled={busy} onClick={() => void availability()}>Change availability period</button>
              <button className="lab-button" disabled={busy} onClick={() => void publication('unpublish')}>Unpublish match</button>
            </> : <button className="lab-button lab-primary" disabled={busy}
              onClick={() => void publication('publish')}>{match.status === 'archived' ? 'Publish match again' : 'Publish match'}</button>}
          </div>}
          {match.status === 'archived' && !match.archiving && !readyToPublish(match) && <p>Restore each original video before publishing again.</p>}
          <div className="flex flex-wrap gap-3">
            {!match.archiving && !match.deleting && match.status !== 'archived' && <button className="lab-button note-danger" disabled={busy}
              onClick={() => void archive('archive')}>Archive match</button>}
            {!match.archiving && !match.deleting && match.status === 'archived' && match.recordings.some((item) => item.status !== 'archived') &&
              <button className="lab-button note-danger" disabled={busy} onClick={() => void archive('restore/cancel')}>Cancel restoration</button>}
            {(match.archiving || match.cleanupPending) && !match.deleting && <button className="lab-button" disabled={busy}
              onClick={() => void archive('archive/retry')}>Retry cleanup</button>}
            {!match.archiving && <button className="lab-button note-danger" disabled={busy} onClick={() => void remove()}>
              {match.deleting ? 'Retry match deletion' : 'Delete permanently'}
            </button>}
          </div>
          {!match.deleting && !match.archiving && <details><summary className="lab-link cursor-pointer">Edit match</summary>
            <MatchForm key={JSON.stringify([match.opponent, match.date, match.competition, match.result, match.venue])} value={match}
              submit={async (value) => { await send(path, 'PATCH', value); setMessage('Match details saved.'); refresh(); }} />
          </details>}
        </>}
      </>}
    </section>
    {match && !match.deleting && (staff ? <>
      <RecordingPanel path={path} match={match} staff={staff} refresh={refresh} />
      <AnalysisPanel path={path} match={match} staff={staff} refresh={refresh} />
    </> : <PlayerReview path={path} match={match} />)}
  </>;
}

function readyToPublish(match: MatchDetail) {
  return match.recordings.length > 0 && match.recordings.every((item) => item.status === 'ready');
}

function matchStatus(match: MatchSummary | MatchDetail) {
  if (match.archiving || match.deleting || match.cleanupPending) return 'Cleanup pending';
  if (match.status === 'archived' && 'recordings' in match) {
    if (readyToPublish(match)) return 'Ready to publish';
    if (match.recordings.some((item) => item.status !== 'archived')) return 'Restoring';
  }
  return match.status === 'archived' ? 'Archived' : match.status === 'published' ? 'Published' : 'Draft';
}

function MatchForm({ value, submit }: { value?: MatchMetadata; submit: (value: MatchMetadata) => Promise<void> }) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const field = (name: string) => String(fields.get(name) ?? '').trim();
    setBusy(true);
    setError('');
    try {
      await submit({
        opponent: field('opponent'), date: field('date'), competition: field('competition') || null,
        result: field('result') || null, venue: (field('venue') || null) as MatchMetadata['venue'],
      });
    } catch (cause) { setError((cause as Error).message); }
    finally { setBusy(false); }
  }

  return <form className="mt-4 space-y-4" onSubmit={(event) => void save(event)}>
    <div className="grid gap-3 sm:grid-cols-2">
      <label className="lab-label">Opponent<input name="opponent" className="lab-input" defaultValue={value?.opponent} maxLength={160} required /></label>
      <label className="lab-label">Match date<input name="date" className="lab-input" type="date" defaultValue={value?.date} required /></label>
      <label className="lab-label">Competition<input name="competition" className="lab-input" defaultValue={value?.competition ?? ''} maxLength={160} /></label>
      <label className="lab-label">Result<input name="result" className="lab-input" defaultValue={value?.result ?? ''} maxLength={80} /></label>
      <label className="lab-label">Venue<select name="venue" className="lab-input" defaultValue={value?.venue ?? ''}>
        <option value="">Unspecified</option><option value="home">Home</option><option value="away">Away</option><option value="neutral">Neutral</option>
      </select></label>
    </div>
    <button className="lab-button lab-primary" disabled={busy}>{busy ? 'Saving…' : value ? 'Save match' : 'Create match'}</button>
    {error && <p className="lab-error" role="alert">{error}</p>}
  </form>;
}
