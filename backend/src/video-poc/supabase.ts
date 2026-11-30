import { serverHeaders, supabaseFetch } from '../accounts/supabase';
import type { RecordingStatus } from '../../../shared/contracts/video-poc';
import type { LegacyLabConfig } from './config';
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

const uploadMatch = (row: VideoRow) => row.upload_id === null ? 'is.null' : `eq.${row.upload_id}`;

export class LegacyLabRepository {
  constructor(private readonly config: LegacyLabConfig, private readonly owner: string) {}

  static async expired(config: LegacyLabConfig) {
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

  async change(row: VideoRow, changes: Partial<Pick<VideoRow, 'status' | 'busy_until' | 'upload_id'>>) {
    const result = await this.request<VideoRow[]>(rows, { ...this.lockFilters(row), select: columns }, 'PATCH', changes);
    if (!result[0]) throw new VideoError(409, 'RECORDING_BUSY', 'The recording changed. Refresh the list and try again.');
    return result[0];
  }

  async remove(row: VideoRow) {
    await this.request<VideoRow[]>(rows, this.lockFilters(row), 'DELETE');
  }

  private filters(id: string) {
    return { team_id: `eq.${this.config.team}`, owner_id: `eq.${this.owner}`, id: `eq.${id}` };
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
