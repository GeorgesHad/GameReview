import { VideoError } from './error';

export type R2Stage = 'request_setup' | 'signing' | 'fetch' | 'response_read' | 'xml_parse' | 'response_validate';
export type R2Operation = 'CreateMultipartUpload' | 'ListParts' | 'CompleteMultipartUpload' | 'HeadObject' |
  'DeleteObject' | 'AbortMultipartUpload' | 'ListMultipartUploads' | 'PresignUploadPart' | 'PresignGetObject';

const authorizationCodes = new Set([
  'AccessDenied', 'UnauthorizedAccess', 'InvalidAccessKeyId', 'InvalidToken', 'ExpiredToken', 'InvalidSecurity',
  'SignatureDoesNotMatch', 'AuthorizationHeaderMalformed', 'RequestTimeTooSkewed', 'RequestExpired',
]);
const providerCodes = new Set([
  ...authorizationCodes, 'NoSuchBucket', 'NoSuchKey', 'NoSuchUpload', 'NotFound', 'InvalidArgument', 'InvalidRequest',
  'InvalidDigest', 'BadDigest', 'InvalidBucketName', 'InvalidPart', 'InvalidPartOrder', 'EntityTooSmall',
  'MalformedXML', 'InternalError', 'ServiceUnavailable', 'SlowDown', 'TooManyRequests', 'NotImplemented',
  'PermanentRedirect', 'TemporaryRedirect', 'IncorrectEndpoint', 'MethodNotAllowed', 'PreconditionFailed',
]);

type FailureCategory = 'signing_failure' | 'network_failure' | 'runtime_exception' | 'authorization_failure' |
  'bucket_not_found' | 'provider_failure' | 'unexpected_redirect' | 'malformed_response';

export function providerCode(value: unknown) {
  return typeof value === 'string' && providerCodes.has(value) ? value : undefined;
}

export function providerRequestId(value: unknown) {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{2,95}$/.test(value) ? value : null;
}

export class R2Failure extends VideoError {
  readonly startRejected: boolean;

  constructor(
    readonly category: FailureCategory,
    readonly reason: string,
    options: { startRejected?: boolean; cause?: unknown } = {},
  ) {
    super(502, 'R2_FAILED', 'Private R2 could not complete the operation. Check the DEV bucket configuration and try again.',
      { cause: options.cause });
    this.startRejected = options.startRejected ?? false;
  }
}

export function providerFailure(code: string | undefined, status: number) {
  if (status >= 300 && status < 400) return new R2Failure('unexpected_redirect', 'R2 redirected the request. Check the account endpoint and bucket jurisdiction.');
  if (code === 'NoSuchBucket') return new R2Failure('bucket_not_found', 'Check the bucket name, account ID and jurisdiction.', { startRejected: status === 404 });
  if ((code && authorizationCodes.has(code)) || status === 401 || status === 403) {
    const signature = code === 'SignatureDoesNotMatch' || code === 'AuthorizationHeaderMalformed';
    return new R2Failure('authorization_failure', signature
      ? 'R2 rejected SigV4. Check the paired keys, endpoint and signed headers.'
      : 'Check the R2 key pair and its Object Read & Write scope on the DEV bucket.',
    { startRejected: !!code && authorizationCodes.has(code) && [400, 401, 403].includes(status) });
  }
  return new R2Failure('provider_failure', 'R2 returned an unsuccessful S3 response. Check the status and provider code.');
}

const exceptionTypes = new Set(['Error', 'TypeError', 'ReferenceError', 'RangeError', 'SyntaxError', 'AbortError',
  'TimeoutError', 'NetworkError', 'NotSupportedError', 'OperationError', 'InvalidStateError', 'DataError']);

export function exceptionType(error: unknown) {
  if (!(error instanceof Error)) return 'NonError';
  return exceptionTypes.has(error.name) ? error.name : 'Error';
}

// Exception messages may contain secrets, URLs and provider XML. Map recognized
// symptoms to static details and keep the original cause off the log and API.
export function exceptionFailure(stage: R2Stage, error: unknown, aborted: boolean) {
  const cause = { cause: error };
  const type = exceptionType(error);
  const message = error instanceof Error ? error.message : '';
  if (stage === 'signing') {
    const reason = /redirect/i.test(message) ? 'The runtime rejected the redirect mode during Request construction.'
      : /crypto|hmac|digest/i.test(message) || ['NotSupportedError', 'OperationError', 'DataError'].includes(type)
        ? 'The runtime could not calculate the SigV4 signature.' : 'SigV4 signing or signed Request construction threw.';
    return new R2Failure('signing_failure', reason, { ...cause, startRejected: true });
  }
  if (stage === 'fetch' || stage === 'response_read') {
    if (aborted || type === 'AbortError' || type === 'TimeoutError') {
      return new R2Failure('network_failure', 'The R2 request timed out or was aborted.', cause);
    }
    if (stage === 'fetch' && (type === 'NetworkError' || /fetch failed|network|socket|connection|dns|tls|ssl/i.test(message))) {
      return new R2Failure('network_failure', 'The R2 connection failed before a response was available.', cause);
    }
    if (stage === 'response_read') return new R2Failure('network_failure', 'The runtime could not read the R2 response body.', cause);
  }
  if (stage === 'xml_parse') return new R2Failure('malformed_response', 'R2 returned invalid XML.', cause);
  const reason = stage === 'request_setup' && /AbortSignal|timeout is not a function/i.test(message)
    ? 'The runtime rejected the outbound request timeout setup.' : 'The Worker threw while running this R2 operation.';
  return new R2Failure('runtime_exception', reason,
    { ...cause, startRejected: stage === 'request_setup' });
}
