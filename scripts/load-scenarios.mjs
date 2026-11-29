import { randomUUID } from 'node:crypto';
import { URL, URLSearchParams } from 'node:url';

export const scenarios = ['auth', 'player', 'coach', 'coach-write', 'storage', 'contention', 'maintenance', 'lifecycle'];
export const writes = new Set(['coach-write', 'storage', 'contention', 'lifecycle']);
export const loopback = (hostname) => ['127.0.0.1', '[::1]', 'localhost'].includes(hostname);

function check(condition, reason) {
  if (!condition) throw new Error(reason);
}

export function scopedSession(config, request, healthState) {
  const list = `/api/v1/teams/${config.team}/categories/${config.category}/matches`;
  const match = `${list}/${config.match}`;
  const notes = `${match}/notes`;
  const storage = () => request('storage.totals', `${list}/storage`);
  const totals = async () => {
    const { used, reserved, cleanup, limit } = await storage();
    check([used, reserved, cleanup, limit].every(Number.isSafeInteger), 'INVALID_STORAGE_TOTALS');
    return { occupied: used + reserved + cleanup, limit };
  };
  const current = () => request('match.detail', match);
  const post = (name, path, body, expected) => request(name, path, { method: 'POST', body, expected });
  const getNotes = (name, params) => request(name, `${notes}?${new URLSearchParams(params)}`);
  const erase = (name, path, body, expected) => request(name, path, { method: 'DELETE', body, expected });
  const record = (id) => `${match}/recordings/${id}`;
  const recording = (detail) => detail.recordings.find(({ id, status, durationMs }) =>
    status === 'ready' && durationMs >= 1000 && (!config.recording || id === config.recording));

  async function scope() {
    const { teams } = await request('auth.profile', '/api/v1/me');
    const team = teams?.find(({ id }) => id === config.team);
    check(team?.categories.some(({ id }) => id === config.category), 'FIXTURE_SCOPE_UNAVAILABLE');
    if (config.scenario === 'player') check(team.role === 'player', 'PLAYER_ACCOUNT_REQUIRED');
    if (['coach', 'coach-write', 'storage', 'contention', 'maintenance', 'lifecycle'].includes(config.scenario)) {
      check(team.role !== 'player', 'STAFF_ACCOUNT_REQUIRED');
    }
    return team;
  }

  async function guard() {
    const detail = await current();
    check(detail.opponent === config.fixture, 'DISPOSABLE_FIXTURE_MISMATCH');
    return detail;
  }

  async function signed(name, path) {
    const result = await post(name, path);
    check(typeof result?.url === 'string' && Number.isFinite(result.expiresIn) && result.expiresIn > 0, 'INVALID_SIGNED_URL_RESPONSE');
    return result;
  }

  async function transfer(path) {
    const { url } = await signed('upload.sign_part', `${path}/parts/1`);
    const target = new URL(url);
    check(loopback(target.hostname) && ['http:', 'https:'].includes(target.protocol)
      && !target.username && !target.password, 'NONLOCAL_MEDIA_TARGET');
    await request('upload.put_part', target, { method: 'PUT', raw: config.video.bytes });
    const { completed } = await request('upload.list_parts', `${path}/parts`);
    check(completed?.includes(1), 'UPLOAD_PART_UNCONFIRMED');
    const complete = () => post('upload.complete', `${path}/complete`);
    check((await complete()).status === 'ready', 'UPLOAD_NOT_READY');
    check((await complete()).status === 'ready', 'COMPLETION_NOT_IDEMPOTENT');
  }

  return {
    scope,
    auth: scope,
    async player() {
      await request('match.player_library', list);
      const selected = recording(await current());
      check(selected, 'PLAYABLE_FIXTURE_REQUIRED');
      const personal = await request('notes.player_personal', notes);
      const teamNotes = await getNotes('notes.player_all', { recording: selected.id });
      check(personal.items?.every(({ players }) => Array.isArray(players) && players.length === 0)
        && teamNotes.items?.every(({ recording, players }) => recording === selected.id && players.length === 0),
      'INVALID_PLAYER_NOTE_SCOPE');
      const urlPath = `${record(selected.id)}/playback`;
      await signed('playback.issue', urlPath);
      // An explicit second issuance exercises the renewal API. Browser timing is tested separately.
      await signed('playback.renew', urlPath);
    },
    async coach(role) {
      await request('match.staff_library', list);
      const categoryPath = list.slice(0, -'/matches'.length);
      await request('staff.roster', `${categoryPath}/members`);
      if (role === 'admin') await request('staff.directory', `/api/v1/teams/${config.team}/members?q=load`);
      await current();
      await request('notes.staff', notes);
    },
    async 'coach-write'() {
      const selected = recording(await guard());
      check(selected, 'PLAYABLE_FIXTURE_REQUIRED');
      const marker = `Phase 7 load ${randomUUID()}`;
      const csv = `Video,Start,End,Players,Note\n"${selected.importKey.replaceAll('"', '""')}",00:00:00,00:00:01,ALL,${marker}`;
      const importId = randomUUID();
      check((await post('csv.preview', `${match}/csv/preview`, { csv })).valid, 'CSV_PREVIEW_REJECTED');
      check((await post('csv.commit', `${match}/csv/import`, { csv, importId })).imported === 1, 'CSV_IMPORT_REJECTED');
      check((await post('csv.replay', `${match}/csv/import`, { csv, importId })).replayed, 'CSV_REPLAY_NOT_IDEMPOTENT');
      let next;
      let removed = false;
      for (let pageNumber = 0; pageNumber < 5; pageNumber++) {
        const page = await getNotes('notes.find_fixture', { recording: selected.id, ...(next && { after: next }) });
        const note = page.items.find(({ text }) => text === marker);
        if (note) {
          await erase('notes.delete_imported', `${notes}/${note.id}`);
          removed = true;
          break;
        }
        next = page.next;
        if (!next) break;
      }
      check(removed, 'IMPORTED_NOTE_NOT_FOUND');
      const data = { recording: selected.id, startMs: 0, endMs: 1000, audience: 'category', players: [], text: marker };
      const { id } = await post('notes.create', notes, data);
      try {
        await request('notes.edit', `${notes}/${id}`, { method: 'PATCH', body: { ...data, text: `${marker} updated` } });
      } finally {
        await erase('notes.delete', `${notes}/${id}`);
      }
    },
    async storage() {
      check((await guard()).status === 'draft', 'DRAFT_FIXTURE_REQUIRED');
      const id = randomUUID();
      const path = record(id);
      const metadata = { id, name: 'load.mp4', title: 'Load fixture', size: config.video.bytes.length, durationMs: 1000, sha256: config.video.sha256 };
      const remove = () => erase('upload.cleanup', path, { confirm: true, noteCount: 0 }, [404, 'RECORDING_NOT_FOUND']);
      const result = await post('upload.initiate', `${match}/recordings`, metadata,
        config.scenario === 'contention' ? [409, 'QUOTA_EXCEEDED'] : undefined).catch((error) => {
        // The server may have reserved capacity before an interrupted response.
        healthState.cleanup.push(remove);
        throw error;
      });
      if (result.expected === 'QUOTA_EXCEEDED') return false;
      healthState.cleanup.push(remove);
      if (config.scenario === 'storage') await transfer(path);
      return true;
    },
    async contention() {
      const { occupied, limit } = await totals();
      healthState.before ??= { occupied, limit };
      check(occupied <= limit, 'STORAGE_LIMIT_EXCEEDED');
      if (await this.storage()) healthState.accepted++;
      else healthState.rejected++;
    },
    async maintenance() {
      await request('maintenance.foreground_list', list);
      await storage();
      await current();
      await request('maintenance.foreground_notes', notes);
    },
    async lifecycle() {
      const detail = await guard();
      check(detail.status === 'published' && detail.recordings.length === 1, 'SINGLE_PUBLISHED_RECORDING_REQUIRED');
      const selected = recording(detail);
      check(selected?.sha256 === config.video.sha256 && selected?.size === config.video.bytes.length, 'EXACT_ORIGINAL_REQUIRED');
      await post('archive.request', `${match}/archive`, { confirm: true, version: detail.version });
      for (let retry = 0; retry < 3 && (await current()).cleanupPending; retry++) {
        await post('archive.retry', `${match}/archive/retry`, { confirm: true });
      }
      const archived = await current();
      check(archived.status === 'archived' && !archived.cleanupPending, 'ARCHIVE_CLEANUP_PENDING');
      const path = record(selected.id);
      await post('restore.initiate', `${path}/restore`, { size: config.video.bytes.length, sha256: config.video.sha256 });
      await transfer(path);
      check((await current()).status === 'archived', 'RESTORE_PUBLISHED_EARLY');
      await post('restore.republish', `${match}/publish`, { retentionDays: null });
      check((await current()).status === 'published', 'REPUBLISH_FAILED');
    },
    totals,
  };
}
