import type { AuthConfig } from '../accounts/supabase';
import type { AppEnv } from '../types';
import { r2Config, legacyLabConfig } from '../video-poc/config';
import { R2VideoStore } from '../video-poc/r2';
import { cleanVideoObject, observedProgress } from '../video-poc/service';
import { LegacyLabRepository } from '../video-poc/supabase';
import { matchRpc } from './repository';

type AssetJob = {
  id: string; token: string; key: string; size: number; pending: boolean; recover: boolean; uploadId: string | null; checkProgress?: boolean;
};
type MaintenanceStorage = Pick<R2VideoStore, 'abort' | 'abortUnknown' | 'delete' | 'head'> & Partial<Pick<R2VideoStore, 'parts'>>;
type JobKind = 'cleanup' | 'verify';

export class RecordingMaintenance {
  constructor(private readonly db: AuthConfig, private readonly storage: MaintenanceStorage, private readonly requestId: string) {}

  expireMatches() { return matchRpc<number>(this.db, 'app_retention_tick', {}); }

  candidates(kind: JobKind, match: string | null = null) {
    return matchRpc<string[]>(this.db, 'app_asset_candidates', { p_kind: kind, p_match: match });
  }

  async run(id: string, kind: JobKind, match: string | null = null) {
    const job = await matchRpc<AssetJob | null>(this.db, 'app_claim_asset', { p_asset: id, p_kind: kind, p_match: match });
    if (!job) return 'busy';

    let result: string;
    try {
      if (!/^recordings\/[\da-f-]{36}\.mp4$/i.test(job.key)) throw new Error('Unexpected managed object key');
      if (job.checkProgress && job.uploadId && this.storage.parts) {
        const parts = await this.storage.parts(job.key, job.uploadId, undefined, true);
        if (await matchRpc<boolean>(this.db, 'app_reconcile_asset_progress', {
          p_asset: job.id, p_token: job.token, p_parts: observedProgress(job.size, parts),
        })) {
          console.info({ event: 'recording.maintenance', requestId: this.requestId, assetId: job.id, kind, result: 'resumed' });
          return 'resumed';
        }
      }
      if (job.recover || kind === 'verify') {
        const object = await this.storage.head(job.key);
        const verified = object?.bytes === job.size && object.type === 'video/mp4';
        if (kind === 'verify' || verified) {
          result = !verified ? 'unavailable' : job.recover ? 'recovered' : 'verified';
        } else {
          await cleanVideoObject(this.storage, job.key, job.pending, job.uploadId);
          result = 'deleted';
        }
      } else {
        await cleanVideoObject(this.storage, job.key, job.pending, job.uploadId);
        result = 'deleted';
      }
    } catch {
      result = 'retry';
    }

    const finished = await matchRpc<{ finished: true } | null>(this.db, 'app_finish_asset', {
      p_asset: job.id, p_token: job.token, p_result: result,
    });
    if (!finished) return 'busy';
    const entry = { event: 'recording.maintenance', requestId: this.requestId, assetId: job.id, kind, result };
    if (result === 'retry' || result === 'unavailable') console.warn(entry);
    else console.info(entry);
    return result;
  }
}

// Drain abandoned uploads from the retired lab using the existing database lease.
async function expireLegacyLab(id: string, repository: LegacyLabRepository, storage: R2VideoStore) {
  const row = await repository.claimExpired(id);
  if (!row) return 'busy';
  if (row.status === 'uploading' && row.upload_id) {
    const parts = await storage.parts(row.id, row.upload_id, undefined, true);
    if (await repository.reconcileExpired(row, observedProgress(row.size_bytes, parts))) return 'resumed';
  } else if (row.status === 'completing') {
    const object = await storage.head(row.id);
    if (object?.bytes === row.size_bytes && object.type === 'video/mp4') {
      await repository.change(row, { status: 'ready', busy_until: null });
      return 'recovered';
    }
  }
  const deleting = await repository.change(row, { status: 'deleting' });
  await cleanVideoObject(storage, row.id, true, deleting.upload_id);
  await repository.remove(deleting);
  return 'deleted';
}

export async function scheduledMaintenance(env: AppEnv['Bindings']) {
  if (env.APP_ENV !== 'dev' && env.APP_ENV !== 'prod') return;
  const requestId = crypto.randomUUID();
  const config = r2Config(env);
  const { SUPABASE_URL: url, SUPABASE_PUBLISHABLE_KEY: publishableKey, SUPABASE_SERVER_SECRET_KEY: secretKey } = env;
  if (!config || !url || !/^https:\/\/[a-z0-9-]+\.supabase\.co$/.test(url) || !publishableKey || !secretKey) {
    console.warn({ event: 'recording.schedule', requestId, result: 'not_configured', environment: env.APP_ENV });
    return;
  }

  const maintenance = new RecordingMaintenance({ url, publishableKey, secretKey }, new R2VideoStore(config, requestId, (key) => key), requestId);
  try {
    const archived = await maintenance.expireMatches();
    for (const kind of ['cleanup', 'verify'] as const) {
      for (const id of await maintenance.candidates(kind)) {
        await maintenance.run(id, kind).catch(() => console.warn({ event: 'recording.maintenance', requestId, kind, result: 'database_retry' }));
      }
    }
    const lab = env.APP_ENV === 'dev' ? legacyLabConfig(env) : null;
    if (lab) {
      for (const row of await LegacyLabRepository.expired(lab)) {
        const repository = new LegacyLabRepository(lab, row.owner_id);
        const result = await expireLegacyLab(row.id, repository, new R2VideoStore(lab, requestId));
        console.info({ event: 'recording.maintenance', requestId, kind: 'dev_lab', result });
      }
    }
    console.info({ event: 'recording.schedule', requestId, archived, environment: env.APP_ENV });
  } catch {
    console.warn({ event: 'recording.schedule', requestId, result: 'retry', environment: env.APP_ENV });
  }
}
