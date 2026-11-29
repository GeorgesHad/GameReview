import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import type { MatchDetail, MatchMetadata, MatchSummary, Page, StorageTotals } from '../../../shared/contracts/matches';
import { applicationApi, ApplicationRequestError } from '../application/api';
import { RecordingPanel } from './RecordingPanel';
import { AnalysisPanel } from './AnalysisPanel';
import { send } from './api';
import { PlayerReview } from './PlayerReview';
import { Capacity } from './Capacity';
import { categoryKey, matchHref, teamKey, unavailableMatchList } from './navigation';

export function MatchWorkspace({ team, category, staff, matchId, userId, restored, notice }: {
  team: string; category: string; staff: boolean; matchId: string | undefined; userId: string; restored: boolean; notice: boolean;
}) {
  const base = `/teams/${team}/categories/${category}/matches`;
  return matchId
    ? <MatchDetails path={`${base}/${encodeURIComponent(matchId)}`} href={matchHref(matchId, team, category)}
      staff={staff} team={team} category={category} userId={userId} restored={restored} />
    : <MatchList base={base} team={team} category={category} staff={staff} notice={notice} />;
}

function MatchList({ base, team, category, staff, notice }: {
  base: string; team: string; category: string; staff: boolean; notice: boolean;
}) {
  const [page, setPage] = useState<Page<MatchSummary>>();
  const [storage, setStorage] = useState<StorageTotals>();
  const [error, setError] = useState('');
  const [loadingMore, setLoadingMore] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    const failed = (cause: Error) => { if (!controller.signal.aborted) setError(cause.message); };
    void applicationApi<Page<MatchSummary>>(base, { signal: controller.signal }).then(setPage).catch(failed);
    if (staff) void applicationApi<StorageTotals>(`${base}/storage`, { signal: controller.signal }).then(setStorage).catch(failed);
    return () => controller.abort();
  }, [base, staff]);

  async function next(after: string) {
    setLoadingMore(true);
    try {
      const result = await applicationApi<Page<MatchSummary>>(`${base}?after=${after}`);
      setPage((current) => ({ items: [...(current?.items ?? []), ...result.items], next: result.next }));
    } catch (cause) { setError((cause as Error).message); }
    finally { setLoadingMore(false); }
  }

  return <section className="lab-panel space-y-4">
    <h2 className="text-xl font-semibold">{staff ? 'Matches' : 'Match review'}</h2>
    {notice && <p role="status">The previously open match is no longer available.</p>}
    {storage && <Capacity storage={storage} />}
    {error && <p className="lab-error" role="alert">{error}</p>}
    {!page ? !error && <p role="status">Loading matches…</p> : page.items.length ? <ul className="divide-y divide-white/15">
      {page.items.map((item) => <li key={item.id} className="flex flex-wrap items-baseline justify-between gap-2 py-3">
        <a className="lab-link break-words" href={matchHref(item.id, team, category)}>{item.opponent}</a>
        <span>{item.date}{item.result && ` · ${item.result}`}{item.competition && ` · ${item.competition}`}{staff && ` · ${item.deleting ? 'Cleanup pending' : item.status}`}</span>
      </li>)}
    </ul> : <p>{staff ? 'No matches in this category.' : 'No published matches in this category.'}</p>}
    {page?.next && <button className="lab-button" disabled={loadingMore} onClick={() => void next(page.next!)}>More matches</button>}
    {staff && <details><summary className="lab-link cursor-pointer">Create match</summary>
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
  const refresh = () => setRevision((value) => value + 1);

  useEffect(() => {
    const controller = new AbortController();
    void applicationApi<MatchDetail>(path, { signal: controller.signal }).then((detail) => {
      if (controller.signal.aborted) return;
      window.sessionStorage.setItem(teamKey, team);
      window.sessionStorage.setItem(categoryKey, category);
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
      await send(`${path}/${action}`, 'POST');
      setMessage(action === 'publish' ? 'Match published.' : 'Match unpublished.');
      refresh();
    } catch (cause) { setError((cause as Error).message); }
    finally { setBusy(false); }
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
      <a className="lab-link" href="/app">Back to matches</a>
      {error && <p className="lab-error" role="alert">{error}</p>}
      {message && <p role="status">{message}</p>}
      {!match ? !error && <p role="status">Loading match…</p> : <>
        <h2 className="text-2xl font-semibold break-words">{match.opponent}</h2>
        <p>{[match.date, match.competition, match.venue, match.result, staff && (match.deleting ? 'Cleanup pending' : match.status)].filter(Boolean).join(' · ')}</p>
        {staff && <>
          <div className="flex flex-wrap gap-3">
            {!match.deleting && match.status !== 'archived' && <button className="lab-button lab-primary" disabled={busy}
              onClick={() => void publication(match.status === 'published' ? 'unpublish' : 'publish')}>
              {match.status === 'published' ? 'Unpublish match' : 'Publish match'}
            </button>}
            <button className="lab-button" disabled={busy} onClick={() => void remove()}>{match.deleting ? 'Retry match deletion' : 'Delete match'}</button>
          </div>
          {!match.deleting && match.status !== 'archived' && <details><summary className="lab-link cursor-pointer">Edit match</summary>
            <MatchForm key={JSON.stringify([match.opponent, match.date, match.competition, match.result, match.venue])} value={match}
              submit={async (value) => { await send(path, 'PATCH', value); setMessage('Match details saved.'); refresh(); }} />
          </details>}
        </>}
      </>}
    </section>
    {match && !match.deleting && (staff ? <>
      <RecordingPanel path={path} match={match} staff={staff} refresh={refresh} />
      <AnalysisPanel path={path} match={match} staff={staff && match.status !== 'archived'} refresh={refresh} />
    </> : <PlayerReview path={path} match={match} />)}
  </>;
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
