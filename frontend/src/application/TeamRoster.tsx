import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { changeMemberCategories, changePlayerUsername, createMember, linkMember, minimumPasswordLength, resetPassword, updateMember, updateProfile } from '../../../shared/contracts/accounts';
import type { Category, Member, Role, RosterPage, Team } from '../../../shared/contracts/accounts';
import { applicationApi } from './api';
import { BulkPlayers } from './BulkPlayers';
import { FilterDisclosure } from './FilterDisclosure';
import { PlayerPicker } from './PlayerPicker';

const field = (data: FormData, name: string) => String(data.get(name) ?? '');
export const roles: Record<Role, string> = { player: 'Player', coach: 'Coach', admin: 'Admin' };
type Form = { action: 'create' | 'link' } | { action: 'edit' | 'reset' | 'username' | 'delete' | 'assign'; member: Member };
const actions = { create: 'Create account', link: 'Link approved account', edit: 'Save member', reset: 'Confirm password reset',
  username: 'Save username', assign: 'Save category assignments', delete: 'Confirm removal from team' };
const usernameHelp = 'Use 3–48 letters, numbers, hyphens, or underscores. Start with a letter or number.';

export function TeamRoster({ team, userId }: { team: Team; userId: string }) {
  const [filters, setFilters] = useState('');
  const [page, setPage] = useState<RosterPage>();
  const [revision, setRevision] = useState(0);
  const [form, setForm] = useState<Form>();
  const [bulk, setBulk] = useState(false);
  const [picker, setPicker] = useState<string>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const admin = team.role === 'admin';
  const teamPath = `/teams/${team.id}`;
  const base = `${teamPath}/members`;
  const appliedFilters = new URLSearchParams(filters);
  const categoryFilter = appliedFilters.get('category');
  const defaultCategory = team.categories.find((category) => category.id === categoryFilter)?.id ?? team.categories[0]?.id;

  useEffect(() => {
    const controller = new AbortController();
    void applicationApi<RosterPage>(`${base}?${filters}`, { signal: controller.signal }).then((result) => {
      if (!controller.signal.aborted) setPage(result);
    }).catch((cause: Error) => { if (!controller.signal.aborted) setError(cause.message); });
    return () => controller.abort();
  }, [base, filters, revision]);

  function prepare(value: Form) {
    setError(''); setNotice(''); setForm(value); setPicker(undefined);
  }

  function complete(message: string) {
    setForm(undefined); setPicker(undefined); setNotice(message);
    setRevision((value) => value + 1);
  }

  async function more() {
    if (!page?.next) return;
    setBusy(true);
    setError('');
    const query = new URLSearchParams(filters);
    query.set('after', page.next);
    try {
      const result = await applicationApi<RosterPage>(`${base}?${query}`);
      setPage({ members: [...page.members, ...result.members], next: result.next });
    } catch (cause) { setError((cause as Error).message); }
    finally { setBusy(false); }
  }

  async function save(event: FormEvent<HTMLFormElement>, current: Form) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const displayName = field(data, 'displayName');
    const categoryId = field(data, 'categoryId');
    const roster = `${teamPath}/categories/${categoryId}/members`;
    const member = 'member' in current ? current.member : undefined;
    const memberPath = `${base}/${member?.id ?? ''}`;
    const scopedMember = `${roster}/${member?.id ?? ''}`;
    let request: { path: string; method: string; body?: object };
    switch (current.action) {
      case 'create': request = { path: roster, method: 'POST', body: createMember.parse({
        displayName, username: field(data, 'username'), password: field(data, 'password'), role: admin ? field(data, 'role') : 'player',
      }) }; break;
      case 'link': request = { path: `${roster}/link`, method: 'POST', body: linkMember.parse({ displayName, userId: field(data, 'userId').trim() }) }; break;
      case 'edit': request = { path: admin ? memberPath : scopedMember, method: 'PATCH', body: admin
        ? updateMember.parse({ displayName, role: field(data, 'role'), active: data.has('active') })
        : updateProfile.parse({ displayName }) }; break;
      case 'reset': request = { path: `${admin ? memberPath : scopedMember}/reset-password`, method: 'POST',
        body: resetPassword.parse({ password: field(data, 'password') }) }; break;
      case 'username': {
        const parsed = changePlayerUsername.safeParse({ username: field(data, 'username') });
        if (!parsed.success) { setError(usernameHelp); return; }
        request = { path: `${memberPath}/username`, method: 'PATCH', body: parsed.data };
        break;
      }
      case 'delete': request = { path: memberPath, method: 'DELETE' }; break;
      case 'assign': {
        const selected = data.getAll('assignments').map(String);
        const add = selected.filter((id) => !current.member.categoryIds.includes(id));
        const remove = current.member.categoryIds.filter((id) => !selected.includes(id));
        if (!add.length && !remove.length) { setForm(undefined); return; }
        request = { path: `${memberPath}/category-assignments`, method: 'PATCH', body: changeMemberCategories.parse({ add, remove }) };
        break;
      }
    }
    setBusy(true); setError(''); setNotice('');
    try {
      await applicationApi(request.path, { method: request.method, ...(request.body && { body: JSON.stringify(request.body) }) });
      if (current.action === 'delete') setPage((value) => value && { ...value, members: value.members.filter((entry) => entry.id !== member?.id) });
      complete(current.action === 'delete' ? `${member?.displayName} was removed from ${team.name}.`
        : current.action === 'reset' ? 'Password reset. Share the new password privately.'
        : current.action === 'username' ? 'Username updated. Share the new username with the player.' : 'Members updated.');
    } catch (cause) { setError((cause as Error).message); }
    finally {
      const password = event.target instanceof HTMLFormElement && event.target.elements.namedItem('password');
      if (password instanceof HTMLInputElement) password.value = '';
      setBusy(false);
    }
  }

  return <section className="lab-panel space-y-4" aria-labelledby="roster-title">
    <h2 id="roster-title" className="text-xl font-semibold">Members</h2>
    {!!team.categories.length && <div className="flex flex-wrap gap-2">
      <button className="lab-button lab-primary" disabled={busy} onClick={() => prepare({ action: 'create' })}>Create account</button>
      <button className="lab-button" disabled={busy} onClick={() => { setPicker(defaultCategory); setForm(undefined); }}>Add existing player</button>
      <button className="lab-button" disabled={busy} onClick={() => setBulk(!bulk)}>Bulk add players</button>
      {admin && <button className="lab-button" disabled={busy} onClick={() => prepare({ action: 'link' })}>Link approved account</button>}
    </div>}
    <FilterDisclosure active={appliedFilters.size}><form className="flex flex-wrap items-end gap-3" onSubmit={(event) => {
      event.preventDefault();
      const query = new URLSearchParams();
      new FormData(event.currentTarget).forEach((value, key) => { if (String(value).trim()) query.set(key, String(value).trim()); });
      if (query.toString() === filters) return;
      setPage(undefined); setFilters(query.toString()); setError('');
    }} onReset={() => { if (filters) { setPage(undefined); setFilters(''); } setError(''); }}>
      <label className="lab-label">Search members<input className="lab-input" name="q" placeholder="Name or username" maxLength={120} /></label>
      <label className="lab-label">Category<select className="lab-input" name="category">
        <option value="">All categories</option>{admin && <option value="unassigned">Unassigned</option>}
        {team.categories.map((category) => <option key={category.id} value={category.id}>{category.name}</option>)}
      </select></label>
      <label className="lab-label">Role<select className="lab-input" name="role">
        <option value="">All roles</option>{Object.entries(roles).map(([role, label]) => <option key={role} value={role}>{label}</option>)}
      </select></label>
      {admin && <label className="lab-label">Status<select className="lab-input" name="status"><option value="">Any status</option>
        <option value="active">Active</option><option value="inactive">Inactive</option></select></label>}
      <button className="lab-button" disabled={busy}>Apply filters</button>
      <button type="reset" className="lab-button" disabled={busy}>Reset filters</button>
    </form></FilterDisclosure>
    {bulk && <BulkPlayers team={team.id} categories={team.categories} current={team.categories.find(({ id }) => id === categoryFilter)?.id}
      close={() => setBulk(false)} finished={() => setRevision((value) => value + 1)} />}
    {picker && <div className="space-y-2">
      <CategorySelect categories={team.categories} value={picker} change={setPicker} label="Assignment category" />
      <PlayerPicker key={picker} base={`${teamPath}/categories/${picker}/members`} close={() => setPicker(undefined)}
        assigned={() => complete('Player added to the category.')} />
    </div>}
    {form && <MemberForm key={`${form.action}-${'member' in form ? form.member.id : ''}`} team={team}
      form={form} admin={admin} busy={busy} defaultCategory={defaultCategory} close={() => setForm(undefined)}
      save={(event) => void save(event, form).catch(() => setError('Check the form fields. Passwords need at least six characters.'))} />}
    {error && <p className="lab-error" role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {!page && !error && <p role="status">Loading members…</p>}
    {!!page && !page.members.length && <p>No members match these filters.</p>}
    <ul className="divide-y divide-emerald-100/15">{page?.members.map((member) => {
      const assigned = team.categories.filter(({ id }) => member.categoryIds.includes(id)).map(({ name }) => name);
      const manage = member.userId !== userId && (admin || member.role === 'player');
      return <li key={member.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
        <div className="min-w-0"><h3 className="break-words font-semibold">{member.displayName}</h3>
          <p className="text-sm text-[#b9c7bc]">{member.username && `@${member.username} · `}{roles[member.role]} · {!member.active && 'Inactive · '}
            {member.role === 'admin' && member.active ? 'All categories' : assigned.join(', ') || 'Unassigned'}</p></div>
        {manage && <details className="space-y-2">
          <summary className="lab-link cursor-pointer" aria-label={`Manage ${member.displayName}`}>Manage</summary>
          <div className="flex flex-wrap gap-2">
            <button className="lab-button" disabled={busy} onClick={() => prepare({ action: 'edit', member })}>Edit details</button>
            {member.canResetPassword && <button className="lab-button" disabled={busy} onClick={() => prepare({ action: 'reset', member })}>Reset password</button>}
            {admin && member.role === 'player' && member.canResetPassword && member.username !== null &&
              <button className="lab-button" disabled={busy} onClick={() => prepare({ action: 'username', member })}>Change username</button>}
            {member.active && member.role !== 'admin' && !!team.categories.length && <button className="lab-button" disabled={busy}
              onClick={() => prepare({ action: 'assign', member })}>Manage categories</button>}
            {admin && member.role !== 'admin' && <button className="lab-button note-danger" disabled={busy}
              aria-label={`Delete ${member.role} ${member.displayName}`} onClick={() => prepare({ action: 'delete', member })}>Remove from team</button>}
          </div>
        </details>}
      </li>;
    })}</ul>
    {page?.next && <button className="lab-button" disabled={busy} onClick={() => void more()}>Load more</button>}
  </section>;
}

function CategorySelect({ categories, value, change, label = 'Category' }: {
  categories: Category[]; value?: string | undefined; change?: (id: string) => void; label?: string;
}) {
  const options = categories.map((category) => <option key={category.id} value={category.id}>{category.name}</option>);
  return <label className="lab-label">{label}{change
    ? <select className="lab-input" value={value} onChange={(event) => change(event.target.value)}>{options}</select>
    : <select className="lab-input" name="categoryId" required defaultValue={value}>{options}</select>}</label>;
}

function MemberForm({ team, form, admin, busy, defaultCategory, close, save }: {
  team: Team; form: Form; admin: boolean; busy: boolean; defaultCategory: string | undefined;
  close: () => void; save: (event: FormEvent<HTMLFormElement>) => void;
}) {
  const member = 'member' in form ? form.member : undefined;
  const assigned = team.categories.filter((category) => member?.categoryIds.includes(category.id));
  return <form className="space-y-3 rounded-lg border border-white/20 p-4" onSubmit={save}>
    {member && <h3 className="font-semibold">{member.displayName}</h3>}
    {(form.action === 'create' || form.action === 'link') && <CategorySelect categories={team.categories} value={defaultCategory} label="Assign to category" />}
    {!admin && (form.action === 'edit' || form.action === 'reset') && <CategorySelect categories={assigned} label="Category scope" />}
    {(form.action === 'create' || form.action === 'link' || form.action === 'edit') &&
      <label className="lab-label">Display name<input className="lab-input" name="displayName" defaultValue={member?.displayName} maxLength={120} required /></label>}
    {form.action === 'create' && <>
      <label className="lab-label">Username<input className="lab-input" name="username" autoCapitalize="none" required minLength={3} maxLength={48} /></label>
      {admin && <label className="lab-label">Team role<select className="lab-input" name="role"><option value="player">Player</option><option value="coach">Coach</option></select></label>}
    </>}
    {form.action === 'username' && <>
      <label className="lab-label">New username<input className="lab-input" name="username" defaultValue={form.member.username ?? ''}
        aria-describedby="new-username-help" autoCapitalize="none" autoComplete="off" spellCheck={false} required minLength={3} maxLength={48} /></label>
      <p id="new-username-help">{usernameHelp} The player will use the new username with their existing password.</p>
    </>}
    {(form.action === 'create' || form.action === 'reset') && <label className="lab-label">
      {form.action === 'create' ? 'Initial password' : 'New password'}<input className="lab-input" name="password" type="password"
        autoComplete="new-password" minLength={minimumPasswordLength} required /></label>}
    {form.action === 'link' && <label className="lab-label">Supabase user ID<input className="lab-input" name="userId" required /></label>}
    {form.action === 'edit' && admin && <>
      <label className="lab-label">Team role<select className="lab-input" name="role" defaultValue={form.member.role}>
        {Object.entries(roles).filter(([role]) => form.member.role === 'coach' || role === 'coach' || role === form.member.role)
          .map(([role, label]) => <option key={role} value={role}>{label}</option>)}
      </select></label>
      <label><input type="checkbox" name="active" defaultChecked={form.member.active} /> Active team membership</label>
    </>}
    {form.action === 'assign' && <fieldset className="flex flex-wrap gap-3">
      <legend>Category assignments</legend>
      <p className="w-full">Select categories to add access. Clear a category to remove access to it.</p>
      {team.categories.map((category) => <label key={category.id} className="flex gap-2">
        <input type="checkbox" name="assignments" value={category.id} defaultChecked={form.member.categoryIds.includes(category.id)} />{category.name}
      </label>)}
    </fieldset>}
    {form.action === 'delete' && <p>Remove this {form.member.role} from {team.name} and all its categories? Their login, other teams, and past notes are kept.</p>}
    <div className="flex flex-wrap gap-2">
      <button className={`lab-button ${form.action === 'delete' ? 'note-danger' : 'lab-primary'}`} disabled={busy}>{actions[form.action]}</button>
      <button type="button" className="lab-button" disabled={busy} onClick={close}>Cancel</button>
    </div>
  </form>;
}
