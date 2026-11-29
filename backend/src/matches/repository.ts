import type { MatchScope } from '../../../shared/contracts/matches';
import type { NewRecording } from '../../../shared/contracts/video-poc';
import { serverHeaders, supabaseFetch } from '../accounts/supabase';
import type { AuthConfig } from '../accounts/supabase';
import { ApiError } from '../error';
import type { Reservation, VideoRow } from '../video-poc/supabase';

const errors: Record<string, string> = {
  MATCH_SCOPE_REQUIRED: 'Your current role does not allow access to this category or action.',
  MATCH_NOT_FOUND: 'This match was not found in the selected category.',
  MATCH_DELETING: 'This match is being deleted. Retry cleanup from the match details.',
  MATCH_ARCHIVED: 'This match is archived.',
  MATCH_INCOMPLETE: 'Finish or remove each intended recording before publishing. At least one ready recording is required.',
  DRAFT_REQUIRED: 'Unpublish this match before adding or removing recordings.',
  RECORDING_LIMIT: 'This match already has the maximum of 24 recordings.',
  RECORDING_UNAVAILABLE: 'Choose an available recording from this match.',
  RECORDING_NOT_FOUND: 'This recording was not found in the match.',
  RECORDING_NOTES_CHANGED: 'The number of associated notes changed. Refresh the match and confirm deletion again.',
  RECORDING_ORDER_CHANGED: 'The recordings changed. Refresh the match and try again.',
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
      id: `eq.${match}`, select: 'team_id,category_id,status,deleting_at', limit: '1',
    }).toString();
    const response = await supabaseFetch(url, { headers: serverHeaders(config.secretKey) });
    if (!response.ok) throw new ApiError(502, 'MATCH_DATABASE_FAILED', 'Could not open this match. Try again.');
    const [row] = await response.json() as { team_id: string; category_id: string; status: string; deleting_at: string | null }[];
    if (!row) throw unavailable;

    // The lookup is internal. Disclose the scope only after the same category check as a scoped detail request.
    const args = { p_actor: actor, p_team: row.team_id, p_category: row.category_id };
    const db = new MatchRepository(config, { ...args, p_match: match });
    const role = await db.rpc<string>('app_match_role', { ...args, p_write: false }).catch((error: unknown) => {
      if (error instanceof ApiError && error.status === 403) throw unavailable;
      throw error;
    });
    if (role === 'player' && (row.status !== 'published' || row.deleting_at)) throw unavailable;
    return { teamId: row.team_id, categoryId: row.category_id };
  }

  matches<T>(action: string, data: object = {}) {
    return this.rpc<T>('app_matches', { ...this.scope, p_action: action, p_data: data });
  }

  analysis<T>(action: string, data: object = {}) {
    return this.rpc<T>('app_match_analysis', { ...this.scope, p_action: action, p_data: data });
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

  async storage() {
    await this.rpc<string>('app_match_role', {
      p_actor: this.scope.p_actor, p_team: this.scope.p_team, p_category: this.scope.p_category, p_write: true,
    });
    return this.rpc<{ used: number; reserved: number }>('app_storage_totals', {});
  }

  private async rpc<T>(name: string, args: object): Promise<T> {
    const response = await supabaseFetch(new URL(`${this.config.url}/rest/v1/rpc/${name}`), {
      method: 'POST', headers: serverHeaders(this.config.secretKey), body: JSON.stringify(args),
    });
    if (!response.ok) {
      const payload = await response.json().catch(() => null) as { message?: string } | null;
      const code = payload?.message;
      if (code && Object.hasOwn(errors, code) && (response.status === 403 || response.status === 404 || response.status === 409)) {
        throw new ApiError(response.status, code, errors[code]!);
      }
      throw new ApiError(502, 'MATCH_DATABASE_FAILED', 'The match database could not complete the request. Check the migration and try again.');
    }
    return await response.json() as T;
  }
}

export class MatchUploadRepository {
  constructor(private readonly db: MatchRepository, private readonly limit: number, private readonly title = '', private readonly cleanup = false, private readonly noteCount?: number) {}

  async get(id: string) {
    return (await this.db.uploads<VideoRow | null>(id, 'get', { cleanup: this.cleanup })) ?? undefined;
  }

  reserve(recording: NewRecording) {
    return this.db.uploads<Reservation>(recording.id, 'reserve', { ...recording, title: this.title, cap: this.limit });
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
    if (!await this.transition<{ removed: true } | null>(row, 'remove')) throw this.changed();
  }

  private transition<T>(row: VideoRow, action: string, changes: object = {}) {
    return this.db.uploads<T>(row.id, action, { previous: row.status, lease: row.busy_until, ...changes });
  }

  private changed() {
    return new ApiError(409, 'RECORDING_BUSY', 'The recording changed. Refresh the match and try again.');
  }
}
