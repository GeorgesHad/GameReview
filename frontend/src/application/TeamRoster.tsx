import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { createPlayer, linkPlayer, resetPassword, updateMember } from '../../../shared/contracts/accounts';
import type { Member, RosterPage } from '../../../shared/contracts/accounts';
import { applicationApi } from './api';

const field = (data: FormData, name: string) => String(data.get(name) ?? '');
const shirt = (data: FormData) => field(data, 'shirtNumber') === '' ? null : Number(field(data, 'shirtNumber'));

function PlayerFields({ member }: { member?: Member }) {
  return (
    <div className="grid gap-3 sm:grid-cols-3">
      <label className="lab-label">Display name<input className="lab-input min-w-0" name="displayName" defaultValue={member?.displayName} required maxLength={120} /></label>
      <label className="lab-label">Player code<input className="lab-input min-w-0" name="playerCode" defaultValue={member?.playerCode ?? ''} readOnly={!!member?.playerCode} maxLength={32} required={!member} /></label>
      <label className="lab-label">Shirt number<input className="lab-input min-w-0" name="shirtNumber" type="number" min={0} max={999} defaultValue={member?.shirtNumber ?? ''} /></label>
    </div>
  );
}

function values(data: FormData) {
  return { displayName: field(data, 'displayName'), playerCode: field(data, 'playerCode').trim().toUpperCase(), shirtNumber: shirt(data) };
}

export function TeamRoster({ teamId, accountChanged }: { teamId: string; accountChanged: () => void }) {
  const [page, setPage] = useState<RosterPage | null>(null);
  const [generation, setGeneration] = useState(0);
  const [mode, setMode] = useState<'create' | 'link' | null>(null);
  const [selection, setSelection] = useState<{ member: Member; action: 'edit' | 'reset' } | null>(null);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const base = `/teams/${teamId}/members`;

  useEffect(() => {
    const controller = new AbortController();
    applicationApi<RosterPage>(base, { signal: controller.signal })
      .then((next) => { if (!controller.signal.aborted) setPage(next); })
      .catch((cause: Error) => { if (!controller.signal.aborted) setError(cause.message); });
    return () => controller.abort();
  }, [base, generation]);

  async function save(event: FormEvent<HTMLFormElement>, action: 'create' | 'link' | 'edit' | 'reset') {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const details = values(data);
    const parsed = action === 'create' ? createPlayer.safeParse({ ...details, email: field(data, 'email').trim(), password: field(data, 'password') })
      : action === 'link' ? linkPlayer.safeParse({ ...details, userId: field(data, 'userId').trim() })
      : action === 'edit' ? updateMember.safeParse({ ...details, playerCode: details.playerCode || null, role: field(data, 'role'), active: data.has('active') })
      : resetPassword.safeParse({ password: field(data, 'password') });
    if (!parsed.success) { setError('Check the fields. Player codes use A–Z, digits, underscores or hyphens, and passwords need at least eight characters.'); return; }
    if ((action === 'edit' || action === 'reset') && !selection) return;

    setWorking(true);
    setError('');
    setNotice('');
    try {
      const path = action === 'link' ? `${base}/link` : selection ? `${base}/${selection.member.id}${action === 'reset' ? '/reset-password' : ''}` : base;
      await applicationApi(path, { method: action === 'edit' ? 'PATCH' : 'POST', body: JSON.stringify(parsed.data) });
      setSelection(null);
      setMode(null);
      setGeneration((previous) => previous + 1);
      if (action === 'edit') accountChanged();
      setNotice(action === 'reset' ? 'Password reset. Share the new password privately.' : 'Roster saved.');
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      const passwordInput = form.elements.namedItem('password');
      if (passwordInput instanceof HTMLInputElement) passwordInput.value = '';
      setWorking(false);
    }
  }

  async function loadMore() {
    if (!page?.next || working) return;
    setWorking(true);
    setError('');
    try {
      const next = await applicationApi<RosterPage>(`${base}?after=${encodeURIComponent(page.next)}`);
      setPage({ members: [...page.members, ...next.members], next: next.next });
    } catch (cause) { setError((cause as Error).message); }
    finally { setWorking(false); }
  }

  return (
    <section className="lab-panel space-y-4" aria-labelledby="roster-title">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id="roster-title" className="text-xl font-semibold">Team members</h2>
        <div className="flex flex-wrap gap-2">
          <button className="lab-button lab-primary" disabled={working || !page} onClick={() => { setSelection(null); setMode('create'); setError(''); }}>Create player</button>
          <button className="lab-button" disabled={working || !page} onClick={() => { setSelection(null); setMode('link'); setError(''); }}>Link existing user</button>
        </div>
      </div>
      {mode && (
        <form className="space-y-3 rounded-xl border border-emerald-100/20 p-4" key={mode} onSubmit={(event) => void save(event, mode)}>
          <h3 className="font-semibold">{mode === 'create' ? 'Create a player account' : 'Link an owner-approved user'}</h3>
          {mode === 'create' ? <>
            <label className="lab-label">Email<input className="lab-input" type="email" name="email" required /></label>
            <label className="lab-label">Initial password<input className="lab-input" type="password" name="password" autoComplete="new-password" minLength={8} required /></label>
          </> : <label className="lab-label">Supabase user ID<input className="lab-input" name="userId" required /></label>}
          <PlayerFields />
          <div className="flex gap-2">
            <button className="lab-button lab-primary" disabled={working}>{mode === 'create' ? 'Create account' : 'Link user'}</button>
            <button type="button" className="lab-button" disabled={working} onClick={() => setMode(null)}>Cancel</button>
          </div>
        </form>
      )}
      {selection && (
        <form className="space-y-3 rounded-xl border border-emerald-100/20 p-4" key={`${selection.member.id}-${selection.action}`} onSubmit={(event) => void save(event, selection.action)}>
          <h3 className="font-semibold">{selection.action === 'edit' ? 'Edit membership' : 'Reset player password'} · {selection.member.displayName}</h3>
          {selection.action === 'edit' ? <>
            <PlayerFields member={selection.member} />
            <label className="lab-label">Team role<select className="lab-input" name="role" defaultValue={selection.member.role}><option value="player">Player</option><option value="admin">Admin</option></select></label>
            <label className="flex items-center gap-2"><input type="checkbox" name="active" defaultChecked={selection.member.active} /> Active membership</label>
          </> : <label className="lab-label">New password<input className="lab-input" name="password" type="password" minLength={8} autoComplete="new-password" required /></label>}
          <div className="flex gap-2">
            <button className="lab-button lab-primary" disabled={working}>{selection.action === 'edit' ? 'Save membership' : 'Confirm password reset'}</button>
            <button type="button" className="lab-button" disabled={working} onClick={() => setSelection(null)}>Cancel</button>
          </div>
        </form>
      )}
      {error && <p role="alert" className="lab-error">{error}</p>}
      {notice && <p role="status" className="text-sm text-[#c3f27d]">{notice}</p>}
      {!page && !error && <p role="status">Loading members…</p>}
      {page && <ul className="divide-y divide-emerald-100/15">
        {page.members.map((member) => <li key={member.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
          <div className="min-w-0"><h3 className="break-words font-semibold">{member.displayName}</h3><p className="text-sm text-[#b9c7bc]">{member.role === 'admin' ? 'Admin' : 'Player'} · {member.active ? 'Active' : 'Inactive'}{member.playerCode ? ` · ${member.playerCode}` : ''}{member.shirtNumber !== null ? ` · #${member.shirtNumber}` : ''}</p></div>
          <div className="flex flex-wrap gap-2">
            <button className="lab-button" disabled={working} aria-label={`Edit ${member.displayName}`} onClick={() => { setMode(null); setSelection({ member, action: 'edit' }); setError(''); }}>Edit</button>
            {member.canResetPassword && <button className="lab-button" disabled={working} aria-label={`Reset password for ${member.displayName}`} onClick={() => { setMode(null); setSelection({ member, action: 'reset' }); setError(''); }}>Reset password</button>}
          </div>
        </li>)}
      </ul>}
      {page?.next && <button className="lab-button" disabled={working} onClick={() => void loadMore()}>Load more</button>}
    </section>
  );
}
