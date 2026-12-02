import { AwsClient } from 'aws4fetch';
import { XMLParser } from 'fast-xml-parser';
import type { SignedVideoUrl } from '../../../shared/contracts/video-poc';
import { exceptionType, sampleSuccess } from '../error';
import type { R2Config } from './config';
import { exceptionFailure, providerCode, providerFailure, providerRequestId, R2Failure } from './r2-diagnostics';
import type { R2Operation, R2Stage } from './r2-diagnostics';

export type R2Part = { number: number; bytes: number; etag: string; modified?: string };
export type R2Object = { bytes: number; type: string | null };
const parser = new XMLParser({ parseTagValue: false });
const repeated = <T>(value: T | T[] | undefined): T[] => value === undefined ? [] : Array.isArray(value) ? value : [value];
const keyFor = (id: string) => `video-poc/${id}.mp4`;

type Operation = {
  stage: R2Stage;
  signal?: AbortSignal;
  providerStatus: number | null;
  providerCode: string | null;
  providerRequestId: string | null;
  providerRayId: string | null;
};

function malformed(reason: string) {
  return new R2Failure('malformed_response', reason);
}

export class R2VideoStore {
  private readonly signer: AwsClient;
  private readonly bucket: string;

  constructor(config: R2Config, private readonly requestId: string, private readonly objectKey = keyFor) {
    this.signer = new AwsClient({
      accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey, service: 's3', region: 'auto', retries: 0,
    });
    this.bucket = `https://${config.account}.r2.cloudflarestorage.com/${config.bucket}`;
  }

  start(id: string): Promise<string> {
    return this.run('CreateMultipartUpload', 'POST', async (operation) => {
      const response = await this.request(operation, id, { uploads: '' }, {
        method: 'POST', headers: { 'Content-Type': 'video/mp4', 'Cache-Control': 'private, no-store' },
      });
      const uploadId = (await this.xml(operation, response)).InitiateMultipartUploadResult?.UploadId;
      if (typeof uploadId !== 'string' || !uploadId || uploadId.length > 4096) {
        throw malformed('Create response had no usable InitiateMultipartUploadResult.UploadId.');
      }
      return uploadId;
    });
  }

  parts(id: string, uploadId: string, part?: number, allowMissing = false): Promise<R2Part[]> {
    return this.run('ListParts', 'GET', async (operation) => {
      const query = { uploadId, 'max-parts': part === undefined ? '300' : '1',
        ...(part !== undefined && { 'part-number-marker': String(part - 1) }) };
      let response;
      try { response = await this.request(operation, id, query, {}); }
      catch (error) {
        if (allowMissing && operation.providerStatus === 404 && operation.providerCode === 'NoSuchUpload') return [];
        throw error;
      }
      const list = (await this.xml(operation, response)).ListPartsResult;
      if (!list || (part === undefined && list.IsTruncated === 'true')) throw malformed('ListPartsResult was absent or truncated.');
      return repeated<{ PartNumber: string; Size: string; ETag: string; LastModified?: string }>(list.Part).map((entry) => {
        const number = Number(entry.PartNumber);
        const bytes = Number(entry.Size);
        if (!Number.isSafeInteger(number) || number < 1 || !Number.isSafeInteger(bytes) || bytes < 1 ||
            typeof entry.ETag !== 'string' || !/^"?[0-9a-f-]+"?$/i.test(entry.ETag)) {
          throw malformed('ListPartsResult contained an invalid part number, size or ETag.');
        }
        const modified = entry.LastModified ? Date.parse(entry.LastModified) : NaN;
        return { number, bytes, etag: entry.ETag, ...(Number.isFinite(modified) && { modified: new Date(modified).toISOString() }) };
      }).filter(({ number }) => part === undefined || number === part);
    });
  }

  complete(id: string, uploadId: string, parts: R2Part[]) {
    return this.run('CompleteMultipartUpload', 'POST', async (operation) => {
      const entries = parts.map(({ number, etag }) => `<Part><PartNumber>${number}</PartNumber><ETag>${etag}</ETag></Part>`);
      const response = await this.request(operation, id, { uploadId }, {
        method: 'POST', headers: { 'Content-Type': 'application/xml' },
        body: `<CompleteMultipartUpload>${entries.join('')}</CompleteMultipartUpload>`,
      });
      if (!(await this.xml(operation, response)).CompleteMultipartUploadResult) {
        throw malformed('R2 did not return CompleteMultipartUploadResult.');
      }
    });
  }

  head(id: string): Promise<R2Object | null> {
    return this.run('HeadObject', 'HEAD', async (operation) => {
      const response = await this.request(operation, id, {}, { method: 'HEAD' }, true);
      if (response.status === 404) return null;
      const size = response.headers.get('Content-Length');
      const bytes = Number(size);
      if (!size || !Number.isSafeInteger(bytes) || bytes < 0) throw malformed('R2 HEAD returned no valid Content-Length.');
      return { bytes, type: response.headers.get('Content-Type') };
    });
  }

  delete(id: string) {
    return this.run('DeleteObject', 'DELETE', async (operation) => {
      await this.request(operation, id, {}, { method: 'DELETE' });
    });
  }

  abort(id: string, uploadId: string) {
    return this.run('AbortMultipartUpload', 'DELETE', async (operation) => {
      try {
        await this.request(operation, id, { uploadId }, { method: 'DELETE' });
      } catch (error) {
        if (!(error instanceof R2Failure) || operation.providerStatus !== 404 || operation.providerCode !== 'NoSuchUpload') throw error;
      }
    });
  }

  async abortUnknown(id: string, limit = 2) {
    const key = this.objectKey(id);
    const uploads = await this.run('ListMultipartUploads', 'GET', async (operation) => {
      const response = await this.request(operation, null, { uploads: '', prefix: key, 'max-uploads': '20' }, {});
      const list = (await this.xml(operation, response)).ListMultipartUploadsResult;
      if (!list || list.IsTruncated !== 'false') throw malformed('ListMultipartUploadsResult was absent or not confirmed complete.');
      return repeated<{ Key: string; UploadId: string }>(list.Upload).filter((upload) => {
        if (typeof upload.Key !== 'string' || typeof upload.UploadId !== 'string' || !upload.UploadId) {
          throw malformed('ListMultipartUploadsResult contained an invalid upload entry.');
        }
        return upload.Key === key;
      });
    });
    for (const upload of uploads.slice(0, limit)) await this.abort(id, upload.UploadId);
    if (uploads.length > limit) throw malformed('Matching multipart uploads remain. Retry cleanup.');
  }

  signPart(id: string, uploadId: string, partNumber: number, bytes: number, expiresIn = 900): Promise<SignedVideoUrl> {
    return this.sign('PresignUploadPart', id, { uploadId, partNumber: String(partNumber) }, 'PUT', expiresIn, { 'Content-Length': String(bytes) });
  }

  signPlayback(id: string): Promise<SignedVideoUrl> {
    return this.sign('PresignGetObject', id, {}, 'GET', 1800);
  }

  async signDownload(id: string) {
    const started = Math.floor(Date.now() / 1000) * 1000;
    const datetime = new Date(started).toISOString().replace(/[:-]|\.\d{3}/g, '');
    const grant = await this.sign('PresignGetObject', id, {}, 'GET', 604800, undefined, datetime);
    return { ...grant, expiresAt: new Date(started + grant.expiresIn * 1000).toISOString() };
  }

  private url(id: string | null, query: Record<string, string>) {
    const segments = id ? this.objectKey(id).split('/') : [];
    if (segments.some((segment) => !segment || segment === '.' || segment === '..')) throw malformed('Invalid storage key.');
    const path = segments.map(encodeURIComponent).join('/');
    const url = new URL(path ? `${this.bucket}/${path}` : this.bucket);
    url.search = new URLSearchParams(query).toString();
    return url;
  }

  private sign(operation: R2Operation, id: string, query: Record<string, string>, method: string, expiresIn: number, headers?: HeadersInit, datetime?: string) {
    return this.run(operation, method, async (trace) => {
      const url = this.url(id, { ...query, 'X-Amz-Expires': String(expiresIn) });
      trace.stage = 'signing';
      const signed = await this.signer.sign(url, { method, ...(headers ? { headers } : {}), redirect: 'manual',
        aws: { signQuery: true, allHeaders: true, ...(datetime && { datetime }) } });
      return { url: signed.url, expiresIn };
    });
  }

  private async request(operation: Operation, id: string | null, query: Record<string, string>, init: RequestInit, allowMissing = false) {
    const url = this.url(id, query);
    operation.signal = AbortSignal.timeout(20_000);
    operation.stage = 'signing';
    const signed = await this.signer.sign(url, { ...init, signal: operation.signal, redirect: 'manual' });
    operation.stage = 'fetch';
    const response = await fetch(signed);
    operation.providerStatus = response.status;
    operation.providerRequestId = providerRequestId(response.headers.get('x-amz-request-id'));
    operation.providerRayId = providerRequestId(response.headers.get('cf-ray'));
    operation.stage = 'response_validate';
    if (!response.ok && !(allowMissing && response.status === 404)) {
      const status = response.status;
      // Redirects and HEAD errors may lack S3 XML. The HTTP status remains useful.
      if ((status < 300 || status >= 400) && init.method !== 'HEAD') await this.xml(operation, response);
      throw providerFailure(undefined, status);
    }
    return response;
  }

  private async xml(operation: Operation, response: Response) {
    operation.stage = 'response_read';
    const text = await response.text();
    if (!response.ok && !text.trimStart().startsWith('<')) throw providerFailure(undefined, response.status);
    operation.stage = 'xml_parse';
    if (text.length > 200_000 || /<!DOCTYPE/i.test(text)) throw malformed('R2 XML exceeded the size limit or contained a DTD.');
    // Validate short control responses; large successful part lists go through
    // shape and part-field checks without a second full scan in the Worker.
    const parsed = parser.parse(text, text.length <= 16_384);
    operation.stage = 'response_validate';
    if (parsed.Error) {
      const code = providerCode(parsed.Error.Code);
      operation.providerCode = code ?? 'UnrecognizedProviderCode';
      operation.providerRequestId ??= providerRequestId(parsed.Error.RequestId);
      throw providerFailure(code, response.status);
    }
    return parsed;
  }

  private async run<T>(operation: R2Operation, method: string, task: (trace: Operation) => Promise<T>) {
    const start = performance.now();
    const trace: Operation = {
      stage: 'request_setup', providerStatus: null, providerCode: null, providerRequestId: null, providerRayId: null,
    };
    const fields = () => ({
      event: 'r2.operation', requestId: this.requestId, operation, method, stage: trace.stage,
      providerStatus: trace.providerStatus, providerCode: trace.providerCode, providerRequestId: trace.providerRequestId,
      providerRayId: trace.providerRayId, durationMs: Math.round(performance.now() - start),
    });
    try {
      const result = await task(trace);
      if (sampleSuccess(this.requestId)) console.info({ ...fields(), outcome: 'ok' });
      return result;
    } catch (error) {
      const failure = error instanceof R2Failure ? error : exceptionFailure(trace.stage, error, trace.signal?.aborted ?? false);
      console.warn({ ...fields(), outcome: 'error', category: failure.category, reason: failure.reason,
        exceptionType: failure.cause === undefined ? null : exceptionType(failure.cause) });
      throw failure;
    }
  }
}
