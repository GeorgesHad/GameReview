import { serverHeaders, supabaseFetch, verifySupabaseUser } from '../accounts/supabase';
import type { NewRecording, RecordingStatus } from '../../../shared/contracts/video-poc';
import type { VideoConfig } from './config';
import { VideoError } from './error';

export type VideoRow = {
  id: string;
  filename: string;
  size_bytes: number;
  duration_ms: number;
  sha256: string;
  status: RecordingStatus;
  expires_at: string;
  busy_until: string | null;
  upload_id: string | null;
  object_key?: string | null;
  asset_id?: string | null;
};

export type PartProgress = { number: number; modified: string };

export type Reservation = { result: 'created' | 'existing'; row: VideoRow } | { result: 'forbidden' | 'conflict' | 'quota' };
const rows = 'video_poc_recordings';
const columns = 'id,filename,size_bytes,duration_ms,sha256,status,expires_at,busy_until,upload_id';

export async function requireDevAdmin(config: VideoConfig, authorization: string | undefined) {
  const userId = await verifySupabaseUser(config, authorization);
  const db = new VideoRepository(config, userId);
  if (!await db.isActiveAdmin()) throw new VideoError(403, 'ADMIN_REQUIRED', 'This account is not an active admin of the configured DEV team.');
  return db;
}

const uploadMatch = (row: VideoRow) => row.upload_id === null ? 'is.null' : `eq.${row.upload_id}`;

export class VideoRepository {
  constructor(private readonly config: VideoConfig, private readonly owner: string) {}

  static async expired(config: VideoConfig) {
    const now = new Date().toISOString();
    const url = new URL(`${config.url}/rest/v1/${rows}`);
    url.search = new URLSearchParams({
      select: 'id,owner_id', team_id: `eq.${config.team}`, status: 'neq.ready',
      expires_at: `lte.${now}`, order: 'expires_at.asc', limit: '1',
      and: `(or(busy_until.is.null,busy_until.lte.${now}),or(part_until.is.null,part_until.lte.${now}))`,
    }).toString();
    const response = await supabaseFetch(url, { headers: serverHeaders(config.secretKey) });
    if (!response.ok) throw new VideoError(502, 'VIDEO_DATABASE_FAILED', 'Could not check expired test uploads.');
    return await response.json() as { id: string; owner_id: string }[];
  }

  async isActiveAdmin() {
    const memberships = await this.request<{ user_id: string }[]>('team_memberships', {
      select: 'user_id,teams!inner(id)', team_id: `eq.${this.config.team}`, user_id: `eq.${this.owner}`,
      active: 'eq.true', role: 'eq.admin', 'teams.active': 'eq.true', limit: '1',
    });
    return memberships.length === 1;
  }

  list() {
    return this.request<VideoRow[]>(rows, { ...this.filters(), select: columns, order: 'created_at.desc', limit: '20' });
  }

  usage() {
    return this.request<number>('rpc/video_poc_usage', {}, 'POST', {});
  }

  async get(id: string) {
    const found = await this.request<VideoRow[]>(rows, { ...this.filters(id), select: columns });
    return found[0];
  }

  reserve(recording: NewRecording) {
    return this.request<Reservation>('rpc/video_poc_reserve', {}, 'POST', {
      p_id: recording.id, p_team: this.config.team, p_owner: this.owner, p_filename: recording.name,
      p_size: recording.size, p_duration: recording.durationMs, p_sha256: recording.sha256, p_cap: this.config.limit,
    });
  }

  async partActivity(row: VideoRow, sign: boolean, parts: PartProgress[]) {
    return (await this.recordActivity(row.id, sign ? 'sign' : 'progress', parts, null, row.upload_id))?.expires_at;
  }

  claimExpired(id: string) {
    return this.recordActivity(id, 'expire', []);
  }

  reconcileExpired(row: VideoRow, parts: PartProgress[]) {
    return this.recordActivity(row.id, 'reconcile', parts, row.busy_until, row.upload_id);
  }

  private recordActivity(id: string, mode: string, parts: PartProgress[], lease: string | null = null, upload: string | null = null) {
    return this.request<VideoRow | null>('rpc/video_poc_part_activity', {}, 'POST', {
      p_id: id, p_team: this.config.team, p_owner: this.owner, p_mode: mode, p_parts: parts, p_lease: lease, p_upload: upload,
    });
  }

  async claim(row: VideoRow, status: 'completing' | 'deleting') {
    const claim = await this.request<VideoRow[]>(rows, {
      ...this.filters(row.id), status: `eq.${row.status}`, upload_id: uploadMatch(row),
      or: `(busy_until.is.null,busy_until.lte.${new Date().toISOString()})`, select: columns,
    }, 'PATCH', { status, busy_until: new Date(Date.now() + 180_000).toISOString() });
    return claim[0];
  }

  async change(row: VideoRow, changes: Partial<Pick<VideoRow, 'status' | 'busy_until' | 'upload_id'>>) {
    const result = await this.request<VideoRow[]>(rows, { ...this.lockFilters(row), select: columns }, 'PATCH', changes);
    if (!result[0]) throw new VideoError(409, 'RECORDING_BUSY', 'The recording changed. Refresh the list and try again.');
    return result[0];
  }

  async remove(row: VideoRow) {
    await this.request<VideoRow[]>(rows, this.lockFilters(row), 'DELETE');
  }

  private filters(id?: string): Record<string, string> {
    return { team_id: `eq.${this.config.team}`, owner_id: `eq.${this.owner}`, ...(id ? { id: `eq.${id}` } : {}) };
  }

  private lockFilters(row: VideoRow) {
    return { ...this.filters(row.id), status: `eq.${row.status}`, upload_id: uploadMatch(row), busy_until: row.busy_until ? `eq.${row.busy_until}` : 'is.null' };
  }

  private async request<T>(path: string, query: Record<string, string>, method = 'GET', body?: object): Promise<T> {
    const url = new URL(`${this.config.url}/rest/v1/${path}`);
    url.search = new URLSearchParams(query).toString();
    const headers = serverHeaders(this.config.secretKey);
    if (method === 'PATCH' || method === 'DELETE') headers.Prefer = 'return=representation';
    const response = await supabaseFetch(url, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
    if (!response.ok) throw new VideoError(502, 'VIDEO_DATABASE_FAILED', 'The DEV recording database is unavailable. Check the migration and Worker settings.');
    return await response.json() as T;
  }
}
