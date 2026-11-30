import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { createMember, linkMember, minimumPasswordLength, resetPassword, updateMember, updateProfile } from '../../../shared/contracts/accounts';
import type { Category, Member, Role, RosterPage, Team } from '../../../shared/contracts/accounts';
import { applicationApi } from './api';
import { BulkPlayers } from './BulkPlayers';
import { PlayerPicker } from './PlayerPicker';

const field = (data: FormData, name: string) => String(data.get(name) ?? '');
export const roles: Record<Role, string> = { player: 'Player', coach: 'Coach', admin: 'Admin' };
type Action = 'create' | 'link' | 'edit' | 'reset' | 'remove' | 'delete-member' | 'assign';
type Form = { action: 'create' | 'link' } | { action: 'edit' | 'reset' | 'remove' | 'delete-member' | 'assign'; member: Member };

export function TeamRoster({ team, category, activeCategoryId, userId }: { team: Team; category?: Category; activeCategoryId?: string | undefined; userId: string }) {
  const [page, setPage] = useState<RosterPage | null>(null);
  const [generation, setGeneration] = useState(0);
  const [filters, setFilters] = useState('');
  const [bulk, setBulk] = useState(false);
  const [picker, setPicker] = useState(false);
  const [form, setForm] = useState<Form | null>(null);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const admin = team.role === 'admin';
  const teamPath = `/teams/${team.id}`;
  const base = category ? `${teamPath}/categories/${category.id}/members` : `${teamPath}/members`;
  const member = form && 'member' in form ? form.member : undefined;
  const removalRole = member?.role === 'coach' ? 'coach' : 'player';

  useEffect(() => {
    const controller = new AbortController();
    applicationApi<RosterPage>(filters ? `${base}?${filters}` : base, { signal: controller.signal })
      .then((next) => { if (!controller.signal.aborted) setPage(next); })
      .catch((cause: Error) => { if (!controller.signal.aborted) setError(cause.message); });
    return () => controller.abort();
  }, [base, filters, generation]);

  function prepare(next: Form) {
    setPicker(false); setForm(next); setError(''); setNotice('');
  }

  async function save(event: FormEvent<HTMLFormElement>, action: Action) {
    event.preventDefault();
    const element = event.currentTarget;
    const data = new FormData(element);
    const displayName = field(data, 'displayName');
    const parsed = action === 'create' ? createMember.safeParse({ displayName, username: field(data, 'username'), password: field(data, 'password'), role: field(data, 'role') })
      : action === 'link' ? linkMember.safeParse({ displayName, userId: field(data, 'userId').trim() })
      : action === 'edit' ? category ? updateProfile.safeParse({ displayName })
        : updateMember.safeParse({ displayName, role: field(data, 'role'), active: data.has('active') })
      : action === 'reset' ? resetPassword.safeParse({ password: field(data, 'password') }) : null;
    const target = action === 'assign' ? team.categories.find((item) => item.id === field(data, 'categoryId')) : undefined;
    if ((parsed && !parsed.success) || (action === 'assign' && (!target || !member))) {
      setError('Check the fields. Use a username of 3–48 letters, digits, underscores or hyphens, starting with a letter or digit. Passwords need at least six characters and at most 72 UTF‑8 bytes.'); return;
    }
    const path = target ? `${teamPath}/categories/${target.id}/members/link` : action === 'link' ? `${base}/link`
      : member ? `${base}/${member.id}${action === 'reset' ? '/reset-password' : ''}` : base;
    const body = target && member ? { displayName: member.displayName, userId: member.userId } : parsed?.data;

    setWorking(true); setError(''); setNotice('');
    try {
      await applicationApi(path, { method: action === 'remove' || action === 'delete-member' ? 'DELETE' : action === 'edit' ? 'PATCH' : 'POST', ...(body ? { body: JSON.stringify(body) } : {}) });
      setForm(null);
      if (action === 'delete-member') {
        setPage((current) => current && { ...current, members: current.members.filter(({ id }) => id !== member?.id) });
      }
      setGeneration((previous) => previous + 1);
      setNotice(action === 'reset' ? 'Password reset. Share the new password privately.'
        : action === 'delete-member' ? `${member?.displayName} was removed from ${team.name}.` : 'Roster saved.');
    } catch (cause) { setError((cause as Error).message); }
    finally {
      const passwordInput = element.elements.namedItem('password');
      if (passwordInput instanceof HTMLInputElement) passwordInput.value = '';
      setWorking(false);
    }
  }

  async function loadMore() {
    if (!page?.next || working) return;
    setWorking(true); setError('');
    try {
      const params = new URLSearchParams(filters);
      params.set('after', page.next);
      const next = await applicationApi<RosterPage>(`${base}?${params}`);
      setPage({ members: [...page.members, ...next.members], next: next.next });
    } catch (cause) { setError((cause as Error).message); }
    finally { setWorking(false); }
  }

  function searchDirectory(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const params = new URLSearchParams();
    new FormData(event.currentTarget).forEach((value, key) => { if (typeof value === 'string' && value.trim()) params.set(key, value.trim()); });
    if (params.toString() === filters) return;
    setPage(null); setForm(null); setError(''); setFilters(params.toString());
  }

  const actionLabel: Record<Action, string> = { create: 'Create account', link: 'Link or assign user', edit: 'Save membership', reset: 'Confirm password reset', remove: 'Confirm category removal', 'delete-member': `Confirm ${removalRole} deletion`, assign: 'Assign category' };
  return (
    <section className="lab-panel space-y-4" aria-labelledby="roster-title">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id="roster-title" className="text-xl font-semibold">{category ? 'Category roster' : 'Team directory'}</h2>
        {category && page && <div className="flex flex-wrap gap-2">
          <button className="lab-button lab-primary" disabled={working} onClick={() => prepare({ action: 'create' })}>Create account</button>
          <button className="lab-button" disabled={working} onClick={() => { setForm(null); setPicker(true); setError(''); setNotice(''); }}>Add existing player</button>
          {admin && <button className="lab-button" disabled={working} onClick={() => prepare({ action: 'link' })}>Link approved account</button>}
        </div>}
      </div>
      {!category && <form className="flex flex-wrap items-end gap-3" onSubmit={searchDirectory}>
        <label className="lab-label">Search directory<input className="lab-input" name="q" placeholder="Name or username" maxLength={120} /></label>
        <label className="lab-label">Role<select className="lab-input" name="role"><option value="">All roles</option>
          {Object.entries(roles).map(([role, label]) => <option key={role} value={role}>{label}</option>)}
        </select></label>
        <label className="lab-label">Category<select className="lab-input" name="category"><option value="">All categories</option>
          {team.categories.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
        </select></label>
        <label className="lab-label">Status<select className="lab-input" name="status"><option value="">Any status</option><option value="active">Active</option><option value="inactive">Inactive</option></select></label>
        <button className="lab-button" disabled={working}>Apply filters</button>
      </form>}
      {team.categories.length > 0 && !bulk && <button type="button" className="lab-button" onClick={() => { setForm(null); setPicker(false); setBulk(true); }}>Bulk add players</button>}
      {bulk && <BulkPlayers team={team.id} categories={team.categories} current={category?.id ?? activeCategoryId}
        close={() => setBulk(false)} finished={() => setGeneration((value) => value + 1)} />}
      {picker && category && <PlayerPicker base={base} close={() => setPicker(false)} assigned={() => {
        setPicker(false); setGeneration((value) => value + 1); setNotice('Player added to the category.');
      }} />}
      {form && (
        <form className="space-y-3 rounded-xl border border-emerald-100/20 p-4" key={`${form.action}-${member?.id ?? ''}`} onSubmit={(event) => void save(event, form.action)}>
          {member && <h3 className="font-semibold">{member.displayName}</h3>}
          {form.action === 'create' || form.action === 'link' || form.action === 'edit' ? (
            <label className="lab-label">{form.action === 'link' ? 'Display name for a new team membership' : 'Display name'}<input className="lab-input" name="displayName" defaultValue={member?.displayName} required maxLength={120} /></label>
          ) : null}
          {form.action === 'create' && <>
            <label className="lab-label">Username<input className="lab-input" name="username" autoCapitalize="none" spellCheck={false} minLength={3} maxLength={48} required /></label>
            <label className="lab-label">Initial password<input className="lab-input" type="password" name="password" autoComplete="new-password" minLength={minimumPasswordLength} required /></label>
            {admin ? <label className="lab-label">Team role<select className="lab-input" name="role"><option value="player">Player</option><option value="coach">Coach</option></select></label>
              : <input type="hidden" name="role" value="player" />}
          </>}
          {form.action === 'link' && <label className="lab-label">Supabase user ID<input className="lab-input" name="userId" required /></label>}
          {form.action === 'edit' && !category && <>
            <label className="lab-label">Team role<select className="lab-input" name="role" defaultValue={form.member.role}>
              {Object.entries(roles).filter(([role]) => form.member.role === 'coach' || role === 'coach' || role === form.member.role)
                .map(([role, label]) => <option key={role} value={role}>{label}</option>)}
            </select></label>
            <label className="flex items-center gap-2"><input type="checkbox" name="active" defaultChecked={form.member.active} /> Active team membership</label>
          </>}
          {form.action === 'assign' && <label className="lab-label">Category<select className="lab-input" name="categoryId" required>
            {team.categories.filter((item) => !form.member.categoryIds.includes(item.id)).map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select></label>}
          {form.action === 'reset' && <label className="lab-label">New password<input className="lab-input" name="password" type="password" minLength={minimumPasswordLength} autoComplete="new-password" required /></label>}
          {form.action === 'remove' && <p>Remove access to {category?.name}?</p>}
          {form.action === 'delete-member' && <p>Remove this {removalRole} from {team.name} and all its categories? Their login, other teams, and past notes are kept.</p>}
          <div className="flex flex-wrap gap-2"><button className={`lab-button ${form.action === 'delete-member' ? 'note-danger' : 'lab-primary'}`} disabled={working}>{actionLabel[form.action]}</button>
            <button type="button" className="lab-button" disabled={working} onClick={() => setForm(null)}>Cancel</button></div>
        </form>
      )}
      {error && <p role="alert" className="lab-error">{error}</p>}
      {notice && <p role="status" className="text-sm text-[#c3f27d]">{notice}</p>}
      {!page && !error && <p role="status">Loading members…</p>}
      {page?.members.length === 0 && !category && <p>No directory members match.</p>}
      {page && <ul className="divide-y divide-emerald-100/15">
        {page.members.map((item) => {
          const manageable = item.userId !== userId && (category ? item.role === 'player' || (admin && item.role === 'coach') : admin);
          const assigned = team.categories.filter((entry) => item.categoryIds.includes(entry.id)).map((entry) => entry.name);
          return <li key={item.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
            <div className="min-w-0"><h3 className="break-words font-semibold">{item.displayName}</h3>
              <p className="text-sm text-[#b9c7bc]">{item.username && `@${item.username} · `}{roles[item.role]} · {!item.active && 'Inactive · '}{item.active && item.role === 'admin' ? 'All categories' : assigned.join(', ') || 'Unassigned'}</p></div>
            {manageable && <div className="flex flex-wrap gap-2">
              <button className="lab-button" disabled={working} aria-label={`Edit ${item.displayName}`} onClick={() => prepare({ member: item, action: 'edit' })}>Edit</button>
              {!category && item.role !== 'admin' && <button className="lab-button note-danger" disabled={working}
                aria-label={`Delete ${item.role} ${item.displayName}`} onClick={() => prepare({ member: item, action: 'delete-member' })}>Delete {item.role}</button>}
              {item.canResetPassword && <button className="lab-button" disabled={working} onClick={() => prepare({ member: item, action: 'reset' })}>Reset password</button>}
              {category ? <button className="lab-button" disabled={working} onClick={() => prepare({ member: item, action: 'remove' })}>Remove from category</button>
                : item.active && item.role !== 'admin' && team.categories.some((entry) => !item.categoryIds.includes(entry.id))
                  && <button className="lab-button" disabled={working} onClick={() => prepare({ member: item, action: 'assign' })}>Assign category</button>}
            </div>}
          </li>;
        })}
      </ul>}
      {page?.next && <button className="lab-button" disabled={working} onClick={() => void loadMore()}>Load more</button>}
    </section>
  );
}
