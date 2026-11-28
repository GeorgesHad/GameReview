import { useState } from 'react';
import type { FormEvent } from 'react';
import { saveCategory, updateProfile } from '../../../shared/contracts/accounts';
import type { Category, Team } from '../../../shared/contracts/accounts';
import { applicationApi } from './api';

export function CategorySettings({ team, refreshed }: { team: Team; refreshed: (id?: string) => void }) {
  const [editing, setEditing] = useState<Category | null>(null);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const value = saveCategory.safeParse({ name: new FormData(form).get('name') });
    if (!value.success) { setError('Enter a category name.'); return; }
    setError(''); setNotice(''); setWorking(true);
    try {
      const response = await applicationApi<{ id: string } | undefined>(`/teams/${team.id}/categories${editing ? `/${editing.id}` : ''}`,
        { method: editing ? 'PATCH' : 'POST', body: JSON.stringify(value.data) });
      setNotice(editing ? 'Category renamed.' : 'Category created.');
      refreshed(response?.id);
      setEditing(null);
      form.reset();
    } catch (cause) { setError((cause as Error).message); }
    finally { setWorking(false); }
  }

  return <section className="lab-panel space-y-4">
    <h2 className="text-xl font-semibold">Manage categories</h2>
    <form key={editing?.id ?? 'new'} className="flex flex-wrap items-end gap-3" onSubmit={(event) => void save(event)}>
      <label className="lab-label">Category name<input className="lab-input" name="name" defaultValue={editing?.name} required maxLength={120} /></label>
      <button className="lab-button lab-primary" disabled={working}>{editing ? 'Save category name' : 'Create category'}</button>
      {editing && <button type="button" className="lab-button" disabled={working} onClick={() => setEditing(null)}>Cancel</button>}
    </form>
    {notice && <p role="status">{notice}</p>}
    {error && <p role="alert" className="lab-error">{error}</p>}
    <ul className="divide-y divide-emerald-100/15">{team.categories.map((item) => <li className="flex items-center justify-between gap-3 py-3" key={item.id}>
      <span>{item.name}</span><button className="lab-button" disabled={working} aria-label={`Rename ${item.name}`} onClick={() => { setEditing(item); setError(''); setNotice(''); }}>Rename</button>
    </li>)}</ul>
  </section>;
}

export function ProfileName({ name, refreshed }: { name: string | null; refreshed: () => void }) {
  const [working, setWorking] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const value = updateProfile.safeParse({ displayName: new FormData(event.currentTarget).get('displayName') });
    if (!value.success) { setError('Enter a display name.'); return; }
    setWorking(true); setError(''); setNotice('');
    try {
      await applicationApi('/me', { method: 'PATCH', body: JSON.stringify(value.data) });
      refreshed(); setNotice('Profile saved.');
    } catch (cause) { setError((cause as Error).message); }
    finally { setWorking(false); }
  }
  return <form className="lab-panel max-w-lg space-y-3" onSubmit={(event) => void save(event)}>
    <h2 className="text-xl font-semibold">Personal profile</h2>
    <label className="lab-label">Your display name<input className="lab-input" name="displayName" defaultValue={name ?? ''} required maxLength={120} /></label>
    <button className="lab-button" disabled={working}>Save profile</button>
    {notice && <p role="status">{notice}</p>}{error && <p role="alert" className="lab-error">{error}</p>}
  </form>;
}
