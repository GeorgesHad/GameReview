import { lazy, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import type { Session } from '@supabase/supabase-js';
import { minimumPasswordLength, password } from '../../../shared/contracts/accounts';
import type { Account } from '../../../shared/contracts/accounts';
import type { MatchScope } from '../../../shared/contracts/matches';
import { teamKey, unavailableMatchList } from '../matches/navigation';
import { MatchWorkspace } from '../matches/MatchWorkspace';
import { videoLabEnabled } from '../video-poc/config';
import { appAuth, applicationApi, signOut } from './api';
import { signInWithUsername } from './username-login';
import { roles, TeamRoster } from './TeamRoster';
import { CategorySettings, ProfileName } from './CategorySettings';
import { categoryPreferenceKey, resolveCategory } from './category-selection';

const overview = '/app';
const currentPage = window.location.pathname.replace(/\/$/, '');
const studioRoute = '/app/studio';
const studioPage = currentPage === studioRoute;
const AnalysisStudio = lazy(() => import('../studio/AnalysisStudio'));
const matchId = /^\/app\/matches\/([^/]+)$/.exec(currentPage)?.[1];
const query = new URLSearchParams(window.location.search);
const scopeInUrl = query.has('team') || query.has('category');
const linkScope = scopeInUrl ? {
  teamId: query.get('team')?.toLowerCase() ?? '', categoryId: query.get('category')?.toLowerCase() ?? '',
} : undefined;

export default function Application() {
  const [session, setSession] = useState<Session | null | undefined>(undefined);

  useEffect(() => {
    const { data: { subscription } } = appAuth.auth.onAuthStateChange((_event, next) => setSession(next));
    return () => subscription.unsubscribe();
  }, []);

  return (
    <main className={`mx-auto space-y-6 px-5 py-8 sm:px-10 ${studioPage ? 'max-w-[106rem]' : 'max-w-5xl'}`}>
      <header className="flex flex-wrap items-center justify-between gap-4">
        <a href="/" className="text-lg font-semibold text-[#daf3bc] hover:underline">Football Match Review</a>
        {session && <button className="lab-button" onClick={() => { window.sessionStorage.removeItem(teamKey); void signOut(); }}>Sign out</button>}
      </header>
      {session === undefined ? <p role="status">Checking session…</p> : session
        ? <Workspace key={session.user.id} />
        : <Login />}
    </main>
  );
}

function Login() {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function login(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    setError('');
    setBusy(true);
    try {
      await signInWithUsername(appAuth, String(fields.get('username')), String(fields.get('password')));
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Sign-in is unavailable. Try again later.'); }
    finally { form.reset(); setBusy(false); }
  }

  return (
    <form className="lab-panel mx-auto max-w-md space-y-4" onSubmit={(event) => void login(event)}>
      <h1 className="text-2xl font-semibold">Team sign-in</h1>
      <label className="lab-label">Username<input className="lab-input" name="username" autoComplete="username" autoCapitalize="none" spellCheck={false} required /></label>
      <label className="lab-label">Password<input className="lab-input" name="password" type="password" autoComplete="current-password" required /></label>
      <button className="lab-button lab-primary" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button>
      {error && <p role="alert" className="lab-error">{error}</p>}
    </form>
  );
}

function Workspace() {
  const [account, setAccount] = useState<Account | null>(null);
  const [error, setError] = useState('');
  const [request, setRequest] = useState(0);
  const [selected, setSelected] = useState(() => window.sessionStorage.getItem(teamKey));
  const [legacyScope, setLegacyScope] = useState<MatchScope>();
  const [routeError, setRouteError] = useState('');
  const [opened] = useState<{ userId: string; href: string } | undefined>(() => window.history.state?.openedMatch);
  const [choices, setChoices] = useState<Record<string, string>>({});

  useEffect(() => {
    const controller = new AbortController();
    applicationApi<Account>('/me', { signal: controller.signal })
      .then((value) => { if (!controller.signal.aborted) { setAccount(value); setError(''); } })
      .catch((cause: Error) => { if (!controller.signal.aborted) setError(cause.message); });
    return () => controller.abort();
  }, [request]);

  const userId = account?.userId;
  useEffect(() => {
    if (!userId || !matchId || scopeInUrl) return;
    const controller = new AbortController();
    void applicationApi<MatchScope>(`/matches/${encodeURIComponent(matchId)}/scope`, { signal: controller.signal })
      .then((scope) => { if (!controller.signal.aborted) setLegacyScope(scope); })
      .catch((cause: Error) => { if (!controller.signal.aborted) setRouteError(cause.message); });
    return () => controller.abort();
  }, [userId]);

  const matchScope = matchId ? linkScope ?? legacyScope : studioPage ? linkScope : undefined;
  const linkedTeam = account?.teams.find((item) => item.id === matchScope?.teamId);
  const linkedCategory = linkedTeam?.categories.find((item) => item.id === matchScope?.categoryId);
  const restored = !!(matchId && userId && opened?.userId === userId &&
    opened.href === window.location.pathname + window.location.search);
  const returnToList = restored && !!matchScope && !linkedCategory;
  useEffect(() => {
    if (returnToList) window.location.replace(unavailableMatchList);
  }, [returnToList]);

  useEffect(() => {
    if (userId && linkedTeam && linkedCategory) {
      window.sessionStorage.setItem(teamKey, linkedTeam.id);
      window.localStorage.setItem(categoryPreferenceKey(userId, linkedTeam.id), linkedCategory.id);
    }
  }, [userId, linkedTeam, linkedCategory]);

  const refresh = () => { setError(''); setRequest((value) => value + 1); };
  if (error) return <section className="lab-panel space-y-3"><p role="alert" className="lab-error">{error}</p><button className="lab-button" onClick={refresh}>Retry</button></section>;
  if (!account) return <p role="status">Loading your teams…</p>;
  const team = linkedCategory ? linkedTeam : account.teams.find((item) => item.id === selected) ?? account.teams[0];
  const preference = team ? categoryPreferenceKey(account.userId, team.id) : undefined;
  const category = linkedCategory ?? (team && preference ? resolveCategory(team.categories, choices[team.id] ?? window.localStorage.getItem(preference)) : undefined);
  const coach = team?.role === 'coach' || team?.role === 'admin';
  const admin = team?.role === 'admin';
  const nav = [{ path: overview, label: 'Matches' }, { path: '/app/password', label: 'Account' }];
  if (coach) nav.splice(1, 0, { path: studioRoute, label: 'Analysis Studio' }, { path: '/app/members', label: 'Members' });
  if (admin) nav.splice(-1, 0, { path: '/app/categories', label: 'Categories' });
  const selectCategory = (id: string) => {
    if (!team || !preference) return;
    window.sessionStorage.setItem(teamKey, team.id);
    window.localStorage.setItem(preference, id);
    if (matchId) window.location.assign(overview);
    else if (studioPage && scopeInUrl) window.location.assign(studioRoute);
    else {
      setSelected(team.id);
      setChoices((current) => ({ ...current, [team.id]: id }));
    }
  };

  return (
    <>
      <section className="lab-panel space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div><h1 className="text-3xl font-semibold">{team?.name ?? 'Your account'}</h1>
            {team && <p className="mt-1 text-sm text-[#b9c7bc]">{roles[team.role]}{category ? ` · ${category.name}` : ''}</p>}</div>
          <div className="flex flex-wrap gap-3">
            {account.teams.length > 1 && <label className="lab-label">Active team
              <select className="lab-input" value={team?.id} onChange={(event) => {
                const next = account.teams.find((item) => item.id === event.target.value);
                if (!next) return;
                window.sessionStorage.setItem(teamKey, next.id);
                const adminPage = currentPage === '/app/categories';
                if (matchId || (adminPage && next.role !== 'admin') || ((studioPage || currentPage === '/app/members') && next.role === 'player')) {
                  window.location.assign(overview);
                } else if (studioPage && scopeInUrl) {
                  window.location.assign(studioRoute);
                } else setSelected(next.id);
              }}>{account.teams.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select>
            </label>}
            {currentPage !== '/app/members' && team && team.categories.length > 1 && <label className="lab-label">Active category
              <select className="lab-input" value={category?.id ?? ''} onChange={(event) => selectCategory(event.target.value)}>
                {!category && <option value="" disabled>Choose a category</option>}
                {team.categories.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
              </select>
            </label>}
          </div>
        </div>
        <nav aria-label="Application" className="flex flex-wrap gap-4 border-t border-emerald-100/15 pt-4 text-sm">
          {nav.map(({ path, label }) => <a className="lab-link" href={path} aria-current={currentPage === path ? 'page' : undefined} key={path}>{label}</a>)}
          {admin && account.videoLabTeamId === team?.id && videoLabEnabled && <a className="lab-link" href="/video-poc">DEV video lab</a>}
        </nav>
      </section>
      {currentPage === '/app/password' ? <><ProfileName name={account.displayName} refreshed={refresh} />{account.username && <PasswordForm username={account.username} />}</>
        : studioPage && (!coach || (scopeInUrl && !linkedCategory)) ? <section className="lab-panel space-y-2">
          <h2 className="text-xl font-semibold">Page unavailable</h2><p role="alert">Analysis Studio requires staff access to the selected category.</p>
        </section>
        : studioPage && coach && team && category ? <AnalysisStudio key={`${account.userId}:${team.id}:${category.id}`}
          user={account.userId} team={team.id} category={category.id} />
        : currentPage === '/app/members' && team && coach ? <TeamRoster key={team.id} team={team} userId={account.userId} />
        : currentPage === '/app/categories' && team && admin ? <CategorySettings key={team.id} team={team} refreshed={refresh} />
        : matchId && !linkedCategory ? <section className="lab-panel space-y-3">
          <a className="lab-link" href={overview}>Back to matches</a>
          {returnToList ? <p role="status">Opening matches…</p>
            : routeError || matchScope ? <p role="alert" className="lab-error">
              {routeError || 'You do not have access to the team and category in this match link.'}
            </p> : <p role="status">Finding match…</p>}
        </section>
        : category && team && (currentPage === overview || matchId)
          ? <MatchWorkspace key={`${team.id}:${category.id}:${team.role}`} team={team.id} category={category.id}
            staff={coach} matchId={matchId} userId={account.userId} restored={restored} notice={query.get('notice') === 'match-unavailable'} />
        : <section className="lab-panel space-y-3">
          <h2 className="text-xl font-semibold">{team?.categories.length && !category ? 'Choose a category' : admin && !category ? 'No categories yet' : team && !category ? 'No assigned category' : !team ? 'No active team' : 'Page unavailable'}</h2>
          {team?.categories.length && !category ? <ul className="flex flex-wrap gap-2">
            {team.categories.map((item) => <li key={item.id}><button className="lab-button" onClick={() => selectCategory(item.id)}>{item.name}</button></li>)}
          </ul> : !category && !admin ? <p>Ask an authorized coach to check your membership.</p> : null}
        </section>}
      {admin && team && !team.categories.length && currentPage === overview && <CategorySettings team={team} refreshed={refresh} />}
    </>
  );
}

function PasswordForm({ username }: { username: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);

  async function change(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    const next = password.safeParse(fields.get('newPassword'));
    const current = String(fields.get('currentPassword'));
    setError('');
    setSaved(false);
    if (!next.success || next.data !== fields.get('confirmation')) { setError('Enter matching new passwords of at least six characters and no more than 72 UTF‑8 bytes.'); return; }
    setBusy(true);
    try {
      try { await signInWithUsername(appAuth, username, current); }
      catch { setError('Could not confirm the current password. Check it and try again.'); return; }
      const { error: update } = await appAuth.auth.updateUser({ password: next.data, current_password: current });
      if (update) { setError('Could not change the password. Check the project password policy and try again.'); return; }
      setSaved(true);
    } catch { setError('The sign-in service could not confirm the password change. Try again.'); }
    finally { form.reset(); setBusy(false); }
  }

  return (
    <form className="lab-panel max-w-lg space-y-4" onSubmit={(event) => void change(event)}>
      <h2 className="text-xl font-semibold">Change password</h2>
      <label className="lab-label">Current password<input className="lab-input" name="currentPassword" type="password" autoComplete="current-password" required /></label>
      <label className="lab-label">New password<input className="lab-input" name="newPassword" type="password" autoComplete="new-password" minLength={minimumPasswordLength} required /></label>
      <label className="lab-label">Confirm new password<input className="lab-input" name="confirmation" type="password" autoComplete="new-password" minLength={minimumPasswordLength} required /></label>
      <button className="lab-button lab-primary" disabled={busy}>{busy ? 'Saving…' : 'Save password'}</button>
      {error && <p role="alert" className="lab-error">{error}</p>}
      {saved && <p role="status" className="text-[#c3f27d]">Password changed.</p>}
    </form>
  );
}
