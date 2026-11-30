import { partBytes, sizeOfPart } from '../../../shared/contracts/video-poc';
import type { NewRecording, Recording, VideoLibrary } from '../../../shared/contracts/video-poc';
import { VideoError } from './error';
import { R2Failure } from './r2-diagnostics';
import type { R2Object, R2Part, R2VideoStore } from './r2';
import type { VideoRepository, VideoRow } from './supabase';

type Repository = Pick<VideoRepository, 'get' | 'reserve' | 'claim' | 'change' | 'remove' | 'partActivity'>
  & Partial<Pick<VideoRepository, 'list' | 'usage'>>;
type Storage = Pick<R2VideoStore, 'start' | 'parts' | 'signPart' | 'head' | 'complete' | 'signPlayback' | 'abort' | 'abortUnknown' | 'delete'>;

export async function cleanVideoObject(storage: Pick<Storage, 'abort' | 'abortUnknown' | 'delete' | 'head'>, key: string,
  pending: boolean, providerId: string | null) {
  if (pending) {
    if (providerId) await storage.abort(key, providerId);
    else await storage.abortUnknown(key);
  }
  await storage.delete(key);
  if (await storage.head(key)) throw new VideoError(502, 'DELETE_UNCONFIRMED', 'The video still exists in storage. Retry cleanup.');
}

function storageKey(row: VideoRow) {
  return row.object_key ?? row.id;
}

function metadata(row: VideoRow): Recording {
  return {
    id: row.id, name: row.filename, size: row.size_bytes, durationMs: row.duration_ms, sha256: row.sha256,
    status: row.status, expiresAt: row.expires_at, busyUntil: row.busy_until,
  };
}

function expired(row: VideoRow) {
  return Date.parse(row.expires_at) <= Date.now();
}

function busy() {
  return new VideoError(409, 'RECORDING_BUSY', 'An operation is in progress. Refresh the list or retry after the displayed time.');
}

function uploadId(row: VideoRow) {
  if (!row.upload_id) throw new VideoError(409, 'UPLOAD_NOT_STARTED', 'The multipart upload has not started. Refresh the list.');
  return row.upload_id;
}

function verifiedParts(row: VideoRow, parts: R2Part[]) {
  return parts.filter((part) => part.bytes === sizeOfPart(row.size_bytes, part.number)).sort((a, b) => a.number - b.number);
}

export function observedProgress(size: number, parts: R2Part[]) {
  return parts.flatMap(({ number, bytes, modified }) =>
    modified && bytes === sizeOfPart(size, number) ? [{ number, modified }] : []);
}

export class VideoService {
  constructor(private readonly db: Repository, private readonly storage: Storage, private readonly limit: number, private readonly quotaMessage = 'The DEV storage budget or recording limit is full. Delete test recordings and retry.') {}

  async list(): Promise<VideoLibrary> {
    if (!this.db.list || !this.db.usage) throw new Error('Video library is unavailable for this repository');
    const [recordings, usedBytes] = await Promise.all([this.db.list(), this.db.usage()]);
    return { recordings: recordings.map(metadata), usedBytes, limitBytes: this.limit };
  }

  async start(recording: NewRecording) {
    const reservation = await this.db.reserve(recording);
    if (reservation.result === 'forbidden') throw new VideoError(403, 'ADMIN_REQUIRED', 'Active DEV admin membership is required.');
    if (reservation.result === 'conflict') throw new VideoError(409, 'RECORDING_CONFLICT', 'This upload ID belongs to a different recording.');
    if (reservation.result === 'quota') throw new VideoError(409, 'QUOTA_EXCEEDED', this.quotaMessage);
    if (!('row' in reservation)) throw new Error('Unexpected reservation result');
    if (reservation.result === 'existing') return metadata(reservation.row);

    let providerId: string;
    try {
      providerId = await this.storage.start(storageKey(reservation.row));
    } catch (error) {
      // An ambiguous create keeps its lease and reservation until R2 cleanup.
      if (error instanceof R2Failure && error.startRejected) {
        try {
          await this.db.remove(reservation.row);
        } catch (cleanupError) {
          throw new VideoError(502, 'RESERVATION_CLEANUP_FAILED',
            'R2 rejected the upload and its reservation could not be released. Delete the reservation after the displayed time.',
            { cause: cleanupError });
        }
      }
      throw error;
    }
    const created = await this.db.change(reservation.row, { status: 'uploading', upload_id: providerId, busy_until: null });
    return metadata(created);
  }

  async listParts(id: string, number?: number) {
    const row = await this.uploading(id);
    if (number !== undefined && (!Number.isSafeInteger(number) || number < 1 || !sizeOfPart(row.size_bytes, number))) {
      throw new VideoError(422, 'INVALID_PART', 'The part number is outside this recording.');
    }
    const parts = await this.storage.parts(storageKey(row), uploadId(row), number);
    const confirmed = await this.db.partActivity(row, false, observedProgress(row.size_bytes, parts));
    if (!confirmed) throw busy();
    if (Date.parse(confirmed) <= Date.now()) throw this.expiredError();
    return { completed: verifiedParts(row, parts).map((part) => part.number) };
  }

  async partUrl(id: string, number: number) {
    const row = await this.uploading(id);
    const bytes = sizeOfPart(row.size_bytes, number);
    if (!Number.isSafeInteger(number) || number < 1 || !bytes) throw new VideoError(422, 'INVALID_PART', 'The part number is outside this recording.');
    if (expired(row)) throw this.expiredError();
    const deadline = await this.db.partActivity(row, true, []);
    if (!deadline) throw busy();
    const expiresIn = Math.max(1, Math.min(900, Math.floor((Date.parse(deadline) - Date.now()) / 1000)));
    return this.storage.signPart(storageKey(row), uploadId(row), number, bytes, expiresIn);
  }

  async complete(id: string) {
    const row = await this.requireRow(id);
    if (row.status === 'ready') return metadata(row);
    if (row.status !== 'uploading' && row.status !== 'completing') throw busy();
    // A completion already attempted before expiration may recover from HEAD.
    if (row.status === 'uploading' && expired(row)) throw this.expiredError();
    const claimed = await this.db.claim(row, 'completing');
    if (!claimed) throw busy();

    const key = storageKey(claimed);
    let object = await this.storage.head(key);
    if (!object) {
      if (expired(claimed)) {
        await this.db.change(claimed, { status: 'uploading', busy_until: null });
        throw this.expiredError();
      }
      const parts = await this.storage.parts(key, uploadId(claimed));
      const usable = verifiedParts(claimed, parts);
      if (parts.length !== Math.ceil(claimed.size_bytes / partBytes) || usable.length !== parts.length ||
          !usable.every((part, index) => part.number === index + 1)) {
        await this.db.change(claimed, { status: 'uploading', busy_until: null });
        throw new VideoError(409, 'PARTS_INCOMPLETE', 'R2 does not have every part at the expected size. Reselect the original file and resume.');
      }
      await this.storage.complete(key, uploadId(claimed), usable);
      object = await this.storage.head(key);
    }
    return this.finish(claimed, object);
  }

  async playback(id: string) {
    const row = await this.requireRow(id);
    if (row.status !== 'ready') throw new VideoError(409, 'NOT_PLAYABLE', 'Complete the upload before requesting playback.');
    return this.storage.signPlayback(storageKey(row));
  }

  async delete(id: string) {
    const row = await this.db.get(id);
    if (!row) return;
    const claimed = await this.db.claim(row, 'deleting');
    if (!claimed) throw busy();
    try {
      if (claimed.object_key !== null) await cleanVideoObject(this.storage, storageKey(claimed), row.status !== 'ready', claimed.upload_id);
    } catch (error) {
      await this.db.change(claimed, { busy_until: null });
      throw error;
    }
    await this.db.remove(claimed);
  }

  async expireLab(id: string, repository: VideoRepository) {
    const row = await repository.claimExpired(id);
    if (!row) return 'busy';
    const key = storageKey(row);
    if (row.status === 'uploading' && row.upload_id) {
      const parts = await this.storage.parts(key, row.upload_id, undefined, true);
      if (await repository.reconcileExpired(row, observedProgress(row.size_bytes, parts))) return 'resumed';
    } else if (row.status === 'completing') {
      const object = await this.storage.head(key);
      if (object?.bytes === row.size_bytes && object.type === 'video/mp4') {
        await this.finish(row, object);
        return 'recovered';
      }
    }
    const deleting = await repository.change(row, { status: 'deleting' });
    await cleanVideoObject(this.storage, key, true, deleting.upload_id);
    await repository.remove(deleting);
    return 'deleted';
  }

  private async finish(row: VideoRow, object: R2Object | null) {
    if (!object) throw new VideoError(502, 'OBJECT_UNCONFIRMED', 'R2 has not confirmed the completed object. Retry completion after the operation timeout.');
    if (object.bytes !== row.size_bytes || object.type !== 'video/mp4') {
      await this.db.change(row, { status: 'deleting', busy_until: null });
      try {
        await this.delete(row.id);
      } catch {
        throw new VideoError(502, 'OBJECT_CLEANUP_FAILED', 'The R2 object has the wrong size or media type and is hidden. Retry deletion to release storage.');
      }
      throw new VideoError(422, 'OBJECT_MISMATCH', 'The R2 object had the wrong size or media type and was removed. Start again.');
    }
    return metadata(await this.db.change(row, { status: 'ready', busy_until: null }));
  }

  private async requireRow(id: string) {
    const row = await this.db.get(id);
    if (!row) throw new VideoError(404, 'RECORDING_NOT_FOUND', 'This recording was not found.');
    return row;
  }

  private async uploading(id: string) {
    const row = await this.requireRow(id);
    if (row.status !== 'uploading') throw new VideoError(409, 'UPLOAD_UNAVAILABLE', 'This recording is not accepting parts. Refresh the list.');
    return row;
  }

  private expiredError() {
    return new VideoError(409, 'UPLOAD_EXPIRED', 'This upload expired. Delete it to release its reservation and start again.');
  }
}
