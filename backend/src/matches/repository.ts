import type { MatchScope, QualityPreset, StorageBreakdown } from '../../../shared/contracts/matches';
import type { NewRecording } from '../../../shared/contracts/video-poc';
import { serverHeaders, supabaseFetch } from '../accounts/supabase';
import type { AuthConfig } from '../accounts/supabase';
import { ApiError } from '../error';
import type { PartProgress, Reservation, VideoRow } from '../video-poc/supabase';

const errors: Record<string, string> = {
  MATCH_SCOPE_REQUIRED: 'Your current role does not allow access to this category or action.',
  MATCH_NOT_FOUND: 'This match was not found in the selected category.',
  MATCH_DELETING: 'This match is being deleted. Retry cleanup from the match details.',
  ARCHIVE_PENDING: 'Finish removing the footage before making this change.',
  MATCH_LIFECYCLE_CHANGED: 'This match changed. Refresh and confirm the action again.',
  MATCH_EXPIRED: 'The availability period ended. Archive this match to continue.',
  MATCH_NOT_PUBLISHED: 'Publish the match before setting its availability.',
  MATCH_NOT_ARCHIVED: 'This match is not archived.',
  RESTORE_FILE_MISMATCH: 'Choose the exact file previously selected for this quality. Its size or fingerprint does not match.',
  QUOTA_EXCEEDED: 'The selected versions exceed the available storage budget. Free space or choose fewer versions.',
  RECORDING_CONFLICT: 'This upload ID belongs to a different recording.',
  MATCH_ARCHIVED: 'This match is archived.',
  MATCH_INCOMPLETE: 'Finish or remove each intended recording before publishing. At least one ready recording is required.',
  DRAFT_REQUIRED: 'Unpublish this match before adding or removing recordings.',
  RECORDING_LIMIT: 'This match already has the maximum of 24 recordings.',
  RECORDING_UNAVAILABLE: 'Choose an available recording from this match.',
  RECORDING_NOT_FOUND: 'This recording was not found in the match.',
  RECORDING_NOTES_CHANGED: 'The number of associated notes changed. Refresh the match and confirm deletion again.',
  RECORDING_ORDER_CHANGED: 'The recordings changed. Refresh the match and try again.',
  NOTE_PUBLICATION_INVALID: 'Before publishing, choose an available recording and verify all assigned players still belong to this category.',
  NOTE_NOT_FOUND: 'This note was not found in the match.',
  IMPORT_ID_REUSED: 'This import was already confirmed with a different CSV or recording mapping. Preview this CSV again.',
};

export class MatchRepository {
  constructor(private readonly config: AuthConfig, private readonly scope: {
    p_actor: string; p_team: string; p_category: string; p_match: string | null;
  }) {}

  static async resolveScope(config: AuthConfig, actor: string, match: string): Promise<MatchScope> {
    const unavailable = new ApiError(404, 'MATCH_NOT_FOUND', 'This match was not found or is no longer available.');
    const url = new URL(`${config.url}/rest/v1/matches`);
    url.search = new URLSearchParams({
      id: `eq.${match}`, select: 'team_id,category_id,status,deleting_at,expires_at', limit: '1',
    }).toString();
    const response = await supabaseFetch(url, { headers: serverHeaders(config.secretKey) });
    if (!response.ok) throw new ApiError(502, 'MATCH_DATABASE_FAILED', 'Could not open this match. Try again.');
    const [row] = await response.json() as { team_id: string; category_id: string; status: string; deleting_at: string | null; expires_at?: string | null }[];
    if (!row) throw unavailable;

    // The lookup is internal. Disclose the scope only after the same category check as a scoped detail request.
    const args = { p_actor: actor, p_team: row.team_id, p_category: row.category_id };
    const db = new MatchRepository(config, { ...args, p_match: match });
    const role = await db.rpc<string>('app_match_role', { ...args, p_write: false }).catch((error: unknown) => {
      if (error instanceof ApiError && error.status === 403) throw unavailable;
      throw error;
    });
    if (role === 'player' && (row.status !== 'published' || row.deleting_at || (row.expires_at && Date.parse(row.expires_at) <= Date.now()))) throw unavailable;
    return { teamId: row.team_id, categoryId: row.category_id };
  }

  matches<T>(action: string, data: object = {}) {
    return this.rpc<T>('app_matches', { ...this.scope, p_action: action, p_data: data });
  }

  analysis<T>(action: string, data: object = {}) {
    return this.rpc<T>('app_match_analysis', { ...this.scope, p_action: action, p_data: data });
  }

  publishNotes(notes: string[] | null) {
    return this.rpc<{ published: number }>('app_publish_match_notes', { ...this.scope, p_ids: notes });
  }

  playerNote<T>(note: string, viewed: boolean) {
    return this.rpc<T>('app_player_note_action', { ...this.scope, p_note: note, p_view: viewed });
  }

  deleteNotes(notes: string[]) {
    return this.rpc<null>('app_delete_match_notes', { ...this.scope, p_notes: notes });
  }

  changeNoteRecording<T>(recording: string, notes: string[]) {
    return this.rpc<T>('app_move_match_notes', { ...this.scope, p_recording: recording, p_notes: notes });
  }

  uploads<T>(id: string, action: string, data: object = {}) {
    return this.rpc<T>('app_match_upload', { ...this.scope, p_recording: id, p_action: action, p_data: data });
  }

  reserveQualities(id: string, data: object) {
    return this.rpc<{ id: string }>('app_reserve_recording_qualities', { ...this.scope, p_recording: id, p_data: data });
  }

  partActivity(row: VideoRow, sign: boolean, parts: PartProgress[]) {
    return this.rpc<string | null>('app_match_part_activity', { ...this.scope, p_recording: row.id,
      p_asset: row.asset_id, p_sign: sign, p_parts: parts });
  }

  breakdown() {
    return this.rpc<StorageBreakdown>('app_storage_breakdown', {
      p_actor: this.scope.p_actor, p_team: this.scope.p_team, p_category: this.scope.p_category,
    });
  }

  archive(action: 'archive' | 'retry' | 'cancel', version: string | null = null) {
    return this.rpc<{ pending: boolean }>('app_archive_match', { ...this.scope, p_action: action, p_version: version });
  }

  requireStaff() {
    return this.rpc<string>('app_match_role', {
      p_actor: this.scope.p_actor, p_team: this.scope.p_team, p_category: this.scope.p_category, p_write: true,
    });
  }

  async storage() {
    await this.requireStaff();
    return this.rpc<{ used: number; reserved: number; cleanup: number }>('app_storage_totals', {});
  }

  private async rpc<T>(name: string, args: object): Promise<T> {
    return matchRpc<T>(this.config, name, args);
  }
}

export async function matchRpc<T>(config: AuthConfig, name: string, args: object): Promise<T> {
  const response = await supabaseFetch(new URL(`${config.url}/rest/v1/rpc/${name}`), {
    method: 'POST', headers: serverHeaders(config.secretKey), body: JSON.stringify(args),
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => null) as { message?: string } | null;
    const code = payload?.message;
    if (code && Object.hasOwn(errors, code) && (response.status === 403 || response.status === 404 || response.status === 409)) {
      throw new ApiError(response.status, code, errors[code]!);
    }
    throw new ApiError(502, 'MATCH_DATABASE_FAILED', 'The match database could not complete the request. Check the migration and try again.');
  }
  try {
    return await response.json() as T;
  } catch (cause) {
    throw new ApiError(502, 'MATCH_DATABASE_FAILED', 'The match database returned an unexpected response. Try again.', { cause });
  }
}

export class MatchUploadRepository {
  pendingDeletion = false;

  constructor(private readonly db: MatchRepository, private readonly limit: number, private readonly title = '', private readonly cleanup = false, private readonly noteCount?: number, private readonly restore = false, private readonly quality?: QualityPreset) {}

  private get selection() {
    return { ...(this.quality && { quality: this.quality }), ...(this.cleanup && { cleanup: true }) };
  }

  async get(id: string) {
    return (await this.db.uploads<VideoRow | null>(id, 'get', { cleanup: this.cleanup, ...this.selection })) ?? undefined;
  }

  reserve(recording: NewRecording) {
    return this.db.uploads<Reservation>(recording.id, 'reserve', { ...recording, title: this.title, cap: this.limit, ...this.selection, ...(this.restore && { restore: true }) });
  }

  async partActivity(row: VideoRow, sign: boolean, parts: PartProgress[]) {
    return (await this.db.partActivity(row, sign, parts)) ?? undefined;
  }

  async claim(row: VideoRow, status: 'completing' | 'deleting') {
    return (await this.transition<VideoRow | null>(row, 'claim', { status, noteCount: this.noteCount })) ?? undefined;
  }

  async change(row: VideoRow, changes: Partial<Pick<VideoRow, 'status' | 'busy_until' | 'upload_id'>>) {
    const result = await this.transition<VideoRow | null>(row, 'change', changes);
    if (!result) throw this.changed();
    return result;
  }

  async remove(row: VideoRow) {
    const result = await this.transition<{ removed: true; pending?: boolean } | null>(row, 'remove');
    if (!result) throw this.changed();
    this.pendingDeletion = result.pending === true;
  }

  private transition<T>(row: VideoRow, action: string, changes: object = {}) {
    return this.db.uploads<T>(row.id, action, { previous: row.status, lease: row.busy_until, ...(row.asset_id !== undefined && { asset: row.asset_id }), ...this.selection, ...changes });
  }

  private changed() {
    return new ApiError(409, 'RECORDING_BUSY', 'The recording changed. Refresh the match and try again.');
  }
}
