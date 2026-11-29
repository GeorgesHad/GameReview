import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import type { Session } from '@supabase/supabase-js';
import { password } from '../../../shared/contracts/accounts';
import type { Account } from '../../../shared/contracts/accounts';
import { videoLabEnabled } from '../video-poc/config';
import { appAuth, applicationApi, signOut } from './api';
import { roles, TeamRoster } from './TeamRoster';
import { CategorySettings, ProfileName } from './CategorySettings';

const teamKey = 'football-review-selected-team';
const categoryKey = 'football-review-selected-category';
const overview = '/app';
const currentPage = window.location.pathname.replace(/\/$/, '');

export default function Application() {
  const [session, setSession] = useState<Session | null | undefined>(undefined);

  useEffect(() => {
    const { data: { subscription } } = appAuth.auth.onAuthStateChange((_event, next) => setSession(next));
    return () => subscription.unsubscribe();
  }, []);

  return (
    <main className="mx-auto max-w-5xl space-y-6 px-5 py-8 sm:px-10">
      <header className="flex flex-wrap items-center justify-between gap-4">
        <a href="/" className="text-lg font-semibold text-[#daf3bc] hover:underline">Football Match Review</a>
        {session && <button className="lab-button" onClick={() => { window.sessionStorage.removeItem(teamKey); window.sessionStorage.removeItem(categoryKey); void signOut(); }}>Sign out</button>}
      </header>
      {session === undefined ? <p role="status">Checking session…</p> : session
        ? <Workspace key={session.user.id} email={session.user.email ?? ''} />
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
      const { error } = await appAuth.auth.signInWithPassword({ email: String(fields.get('email')).trim(), password: String(fields.get('password')) });
      if (error) setError(error.status === 429 ? 'Too many sign-in attempts. Wait and try again.' : 'Sign-in failed. Check your email and password, or contact your team administrator.');
    } catch { setError('Could not reach sign-in. Check your connection and try again.'); }
    finally { form.reset(); setBusy(false); }
  }

  return (
    <form className="lab-panel mx-auto max-w-md space-y-4" onSubmit={(event) => void login(event)}>
      <h1 className="text-2xl font-semibold">Team sign-in</h1>
      <label className="lab-label">Email<input className="lab-input" name="email" type="email" autoComplete="username" required /></label>
      <label className="lab-label">Password<input className="lab-input" name="password" type="password" autoComplete="current-password" required /></label>
      <button className="lab-button lab-primary" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button>
      {error && <p role="alert" className="lab-error">{error}</p>}
    </form>
  );
}

function Workspace({ email }: { email: string }) {
  const [account, setAccount] = useState<Account | null>(null);
  const [error, setError] = useState('');
  const [request, setRequest] = useState(0);
  const [selected, setSelected] = useState(() => window.sessionStorage.getItem(teamKey));
  const [selectedCategory, setSelectedCategory] = useState(() => window.sessionStorage.getItem(categoryKey));

  useEffect(() => {
    const controller = new AbortController();
    applicationApi<Account>('/me', { signal: controller.signal })
      .then((value) => { if (!controller.signal.aborted) { setAccount(value); setError(''); } })
      .catch((cause: Error) => { if (!controller.signal.aborted) setError(cause.message); });
    return () => controller.abort();
  }, [request]);

  const refresh = () => { setError(''); setRequest((value) => value + 1); };
  if (error) return <section className="lab-panel space-y-3"><p role="alert" className="lab-error">{error}</p><button className="lab-button" onClick={refresh}>Retry</button></section>;
  if (!account) return <p role="status">Loading your teams…</p>;
  const team = account.teams.find((item) => item.id === selected) ?? account.teams[0];
  const category = team?.categories.find((item) => item.id === selectedCategory) ?? team?.categories[0];
  const coach = team?.role === 'coach' || team?.role === 'elevated_coach';
  const elevated = team?.role === 'elevated_coach';
  const nav = [{ path: overview, label: 'Overview' }, { path: '/app/password', label: 'Account' }];
  if (coach && category) nav.splice(1, 0, { path: '/app/members', label: 'Category roster' });
  if (elevated) nav.splice(-1, 0, { path: '/app/directory', label: 'Team directory' }, { path: '/app/categories', label: 'Categories' });
  const selectCategory = (id: string) => { setSelectedCategory(id); window.sessionStorage.setItem(categoryKey, id); };

  return (
    <>
      <section className="lab-panel space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div><h1 className="text-3xl font-semibold">{team?.name ?? 'Your account'}</h1>
            {team && <p className="mt-1 text-sm text-[#b9c7bc]">{roles[team.role]}{category ? ` · ${category.name}` : ''}</p>}</div>
          <div className="flex flex-wrap gap-3">
            {account.teams.length > 1 && <label className="lab-label">Active team
              <select className="lab-input" value={team?.id} onChange={(event) => {
                setSelected(event.target.value); window.sessionStorage.setItem(teamKey, event.target.value);
              }}>{account.teams.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select>
            </label>}
            {team && team.categories.length > 1 && <label className="lab-label">Active category
              <select className="lab-input" value={category?.id} onChange={(event) => selectCategory(event.target.value)}>
                {team.categories.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
              </select>
            </label>}
          </div>
        </div>
        <nav aria-label="Application" className="flex flex-wrap gap-4 border-t border-emerald-100/15 pt-4 text-sm">
          {nav.map(({ path, label }) => <a className="lab-link" href={path} aria-current={currentPage === path ? 'page' : undefined} key={path}>{label}</a>)}
          {elevated && videoLabEnabled && <a className="lab-link" href="/video-poc">DEV video lab</a>}
        </nav>
      </section>
      {currentPage === '/app/password' ? <><ProfileName name={account.displayName} refreshed={refresh} /><PasswordForm email={email} /></>
        : currentPage === '/app/members' && team && coach && category ? <TeamRoster key={category.id} team={team} category={category} userId={account.userId} />
        : currentPage === '/app/directory' && team && elevated ? <TeamRoster key={team.id} team={team} userId={account.userId} />
        : currentPage === '/app/categories' && team && elevated ? <CategorySettings key={team.id} team={team} refreshed={(id) => { if (id) selectCategory(id); refresh(); }} />
        : ['/app/members', '/app/directory', '/app/categories'].includes(currentPage) ? <section className="lab-panel"><p role="alert">You do not have access to this roster or category management.</p></section>
        : <section className="lab-panel space-y-2">
          <h2 className="text-xl font-semibold">{category ? coach ? 'Matches' : 'Match review' : team ? 'No assigned category' : 'No active team'}</h2>
          <p className="text-sm text-[#b9c7bc]">{category ? coach ? 'Match management will appear here.' : 'Published match reviews will appear here.'
            : 'Ask an authorized coach to check your membership.'}</p>
        </section>}
    </>
  );
}

function PasswordForm({ email }: { email: string }) {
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
    if (!next.success || next.data !== fields.get('confirmation')) { setError('Enter matching new passwords of at least eight characters and no more than 72 UTF‑8 bytes.'); return; }
    setBusy(true);
    try {
      const { error: verification } = await appAuth.auth.signInWithPassword({ email, password: current });
      if (verification) { setError('Could not confirm the current password. Check it and try again.'); return; }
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
      <label className="lab-label">New password<input className="lab-input" name="newPassword" type="password" autoComplete="new-password" minLength={8} required /></label>
      <label className="lab-label">Confirm new password<input className="lab-input" name="confirmation" type="password" autoComplete="new-password" minLength={8} required /></label>
      <button className="lab-button lab-primary" disabled={busy || !email}>{busy ? 'Saving…' : 'Save password'}</button>
      {error && <p role="alert" className="lab-error">{error}</p>}
      {saved && <p role="status" className="text-[#c3f27d]">Password changed.</p>}
    </form>
  );
}
