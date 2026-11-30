import { useState } from 'react';
import { bulkPlayer, maxBulkPlayers, password, username } from '../../../shared/contracts/accounts';
import type { BulkNameStatus, BulkPlayerResult, Category } from '../../../shared/contracts/accounts';
import { applicationApi, ApplicationRequestError } from './api';
import { playerCsv, playerDrafts } from './bulk-players';
import type { PlayerDraft } from './bulk-players';

type Result = { message: string; ok: boolean; retry: boolean; credentials?: boolean };
type Row = PlayerDraft & { id: string; action: 'create' | 'assign'; selected: boolean; attempted?: boolean; result?: Result };

function download(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function BulkPlayers({ team, categories, current, finished, close }: {
  team: string; categories: Category[]; current: string | undefined; finished: () => void; close: () => void;
}) {
  const [names, setNames] = useState('');
  const [rows, setRows] = useState<Row[]>([]);
  const [targets, setTargets] = useState<string[]>(() => current ? [current] : categories.length === 1 ? [categories[0]!.id] : []);
  const [statuses, setStatuses] = useState<Record<string, BulkNameStatus>>();
  const [shared, setShared] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const base = `/teams/${team}/members/bulk`;
  const submitted = rows.some((row) => row.attempted);
  const post = <T,>(path: string, body: object) => applicationApi<T>(path, { method: 'POST', body: JSON.stringify(body) });
  const canonical = (value: string) => value.trim().toLowerCase();
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(canonical(row.username), (counts.get(canonical(row.username)) ?? 0) + 1);
  const duplicate = (row: Row) => (counts.get(canonical(row.username)) ?? 0) > 1;
  const ready = (row: Row) => {
    const status = statuses?.[canonical(row.username)];
    return !row.result?.ok && (row.attempted ? row.result?.retry
      : !duplicate(row) && (row.action === 'assign' ? status === 'existing' : status === 'available'));
  };

  function preview(value: string, csv: boolean) {
    setError(''); setStatuses(undefined);
    try {
      setRows(playerDrafts(value, csv).map((row) => ({ ...row, id: crypto.randomUUID(), action: 'create', selected: false })));
      setNames('');
    } catch (cause) { setError((cause as Error).message); }
  }

  function update(id: string, changes: Partial<Row>) {
    setRows((previous) => previous.map((row) => row.id === id ? { ...row, ...changes } : row));
  }

  async function check() {
    setError('');
    if (!targets.length || targets.length > 12) { setError('Choose between one and 12 categories.'); return; }
    const usernames = rows.filter((row) => !row.attempted).map((row) => username.safeParse(row.username));
    if (usernames.some((row) => !row.success)) { setError('Use usernames of 3–48 letters, digits, underscores or hyphens, starting with a letter or digit.'); return; }
    if (!usernames.length) return;
    setBusy(true);
    try {
      setStatuses(await post<Record<string, BulkNameStatus>>(`${base}/preview`,
        { categoryIds: targets, usernames: usernames.flatMap((row) => row.success ? [row.data] : []) }));
    } catch (cause) { setError((cause as Error).message); }
    finally { setBusy(false); }
  }

  async function submit() {
    const pending = rows.filter(ready).map((row) => ({
      row, payload: bulkPlayer.safeParse(row.action === 'assign'
        ? { action: row.action, username: row.username, categoryIds: targets }
        : { action: row.action, username: row.username, displayName: row.displayName, password: row.password,
          categoryIds: targets, role: 'player', attemptId: row.id }),
    }));
    if (!pending.length) return;
    if (pending.some(({ payload }) => !payload.success)) {
      setError('Check names and passwords. Passwords need at least six characters and at most 72 UTF-8 bytes.');
      return;
    }
    setBusy(true); setError('');
    let changed = false;
    try {
      for (const { row, payload } of pending) {
        if (!payload.success) continue;
        update(row.id, { attempted: true });
        try {
          const result = await post<BulkPlayerResult>(base, payload.data);
          changed = true;
          const credentials = row.action === 'create' && result.credentialsConfirmed === true;
          update(row.id, {
            result: { ok: true, retry: false, credentials, message: row.action === 'assign' ? 'Assigned existing player'
              : credentials ? 'Created player' : 'Created player. Initial credentials could not be confirmed.' },
            ...(!credentials && { password: '' }),
          });
        } catch (cause) {
          const retry = !(cause instanceof ApplicationRequestError) || cause.status >= 500 || cause.status === 429
            || cause.code === 'BULK_AUTH_PENDING' || cause.code === 'PASSWORD_RESET_PENDING';
          update(row.id, { result: { ok: false, retry, message: (cause as Error).message } });
          if (cause instanceof ApplicationRequestError && cause.status === 429) {
            setError('Sign-in service rate limit. Wait before continuing with the remaining rows.');
            break;
          }
        }
        if (row !== pending.at(-1)?.row) await new Promise((resolve) => window.setTimeout(resolve, 500));
      }
    } finally { setBusy(false); if (changed) finished(); }
  }

  function applyPassword() {
    setError('');
    const value = password.safeParse(shared);
    if (!value.success) { setError('Enter a shared password of at least six characters and at most 72 UTF-8 bytes.'); return; }
    setRows((previous) => previous.map((row) => row.selected && !row.attempted && row.action === 'create' ? { ...row, password: value.data } : row));
    setShared('');
  }

  function credentials() {
    const list = rows.filter((row) => row.result?.credentials && row.password);
    if (!list.length) return;
    download('player-credentials.csv', playerCsv(['Username', 'Password'], list.map((row) => [canonical(row.username), row.password])));
    setRows((previous) => previous.map((row) => row.result?.credentials ? { ...row, password: '' } : row));
  }

  const exportable = rows.some((row) => row.result?.credentials && row.password);
  return <section className="space-y-4 rounded-xl border border-emerald-100/20 p-4" aria-label="Bulk add players">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="text-lg font-semibold">Bulk add players</h3>
      <button type="button" className="lab-button" disabled={busy} onClick={() => {
        if (!exportable || window.confirm('Close and discard the undownloaded player passwords?')) close();
      }}>Close bulk add</button>
    </div>
    {!rows.length && <div className="space-y-3">
      <label className="lab-label">Player names, one per line<textarea className="lab-input w-full" rows={4} value={names} onChange={(event) => setNames(event.target.value)} maxLength={16_384} /></label>
      <div className="flex flex-wrap items-end gap-2">
        <button className="lab-button" onClick={() => preview(names, false)}>Preview names</button>
        <button className="lab-button" onClick={() => download('player-template.csv', 'Name,Username,Password\r\n')}>Download CSV template</button>
        <label className="lab-label">Import player CSV<input type="file" className="lab-input max-w-full" accept=".csv,text/csv"
          onChange={(event) => {
            const file = event.target.files?.[0];
            if (!file) return;
            if (file.size > 16_384) setError('Choose a CSV smaller than 16 KiB.');
            else void file.text().then((text) => preview(text, true)).catch(() => setError('Could not read the CSV.'));
          }} /></label>
      </div>
      <p className="text-sm">Up to {maxBulkPlayers} players. Blank CSV usernames and passwords are generated for review. To assign an existing player, enter their username and choose “Assign existing player”.</p>
    </div>}
    {!!rows.length && <>
      <fieldset className="flex flex-wrap gap-3" disabled={busy || submitted}><legend className="font-semibold">Assign to categories</legend>
        {categories.map((category) => <label key={category.id} className="flex items-center gap-2">
          <input type="checkbox" checked={targets.includes(category.id)} onChange={(event) => {
            setTargets(event.target.checked ? [...targets, category.id] : targets.filter((id) => id !== category.id)); setStatuses(undefined);
          }} />{category.name}
        </label>)}
      </fieldset>
      <ol className="space-y-3">
        {rows.map((row, index) => <li key={row.id} className="space-y-2 rounded-lg border border-white/15 p-3">
          <fieldset disabled={busy || row.attempted} className="grid min-w-0 gap-2 sm:grid-cols-2">
            <legend className="font-semibold">Player {index + 1}</legend>
            <label className="lab-label">Action<select className="lab-input" value={row.action} onChange={(event) => update(row.id, { action: event.target.value === 'assign' ? 'assign' : 'create' })}>
              <option value="create">Create new account</option><option value="assign">Assign existing player</option>
            </select></label>
            <label className="lab-label">Username<input className="lab-input" value={row.username} autoCapitalize="none" spellCheck={false}
              onChange={(event) => { update(row.id, { username: event.target.value }); setStatuses(undefined); }} /></label>
            {row.action === 'create' && <>
              <label className="lab-label">Name<input className="lab-input" value={row.displayName} maxLength={120} onChange={(event) => update(row.id, { displayName: event.target.value })} /></label>
              <label className="lab-label">Initial password<input className="lab-input" type="password" autoComplete="new-password"
                value={row.password} onChange={(event) => update(row.id, { password: event.target.value })} /></label>
              <label className="flex items-center gap-2"><input type="checkbox" checked={row.selected}
                onChange={(event) => update(row.id, { selected: event.target.checked })} />Use shared password</label>
            </>}
            <button className="lab-button justify-self-start" aria-label={`Remove player ${index + 1}`} onClick={() => setRows((previous) => previous.filter(({ id }) => id !== row.id))}>Remove row</button>
          </fieldset>
          {duplicate(row) && <p className="lab-error">This username appears more than once in the batch.</p>}
          {!row.attempted && statuses?.[canonical(row.username)] === 'existing' && <p>Existing player on this team. Choose “Assign existing player” to keep their credentials.</p>}
          {!row.attempted && statuses?.[canonical(row.username)] === 'taken' && <p className="lab-error">Username is unavailable. Choose a different one.</p>}
          {row.result && <p className={row.result.ok ? 'text-[#c3f27d]' : 'lab-error'}>{row.result.message}{!row.result.ok && (row.result.retry ? ' This row can be retried.' : ' Start a new row to change the submitted details.')}</p>}
        </li>)}
      </ol>
      <div className="flex flex-wrap items-end gap-2">
        {rows.some((row) => !row.attempted && row.action === 'create') && <>
          <label className="lab-label">Shared initial password<input className="lab-input" autoComplete="new-password" type="password" value={shared} onChange={(event) => setShared(event.target.value)} /></label>
          <button className="lab-button" disabled={busy || !rows.some((row) => row.selected && !row.attempted && row.action === 'create')} onClick={applyPassword}>Apply to selected rows</button>
        </>}
        {rows.some((row) => !row.attempted) && <button className="lab-button" disabled={busy} onClick={() => void check()}>Check usernames</button>}
        <button className="lab-button lab-primary" disabled={busy || !rows.some(ready)} onClick={() => void submit()}>
          {busy ? 'Working…' : rows.some((row) => row.result?.retry) ? 'Continue or retry failed rows' : 'Confirm ready rows'}
        </button>
      </div>
      {exportable && <div className="space-y-2">
        <button className="lab-button" disabled={busy} onClick={credentials}>Download new player credentials</button>
        <p className="text-sm">Store this one-time CSV securely. Spreadsheet formula prefixes are escaped with an apostrophe. If distributing from plain text, remove the escape apostrophe.</p>
      </div>}
    </>}
    {error && <p role="alert" className="lab-error">{error}</p>}
  </section>;
}
