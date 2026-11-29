import type { ContentfulStatusCode } from 'hono/utils/http-status';

export class ApiError extends Error {
  constructor(readonly status: ContentfulStatusCode, readonly code: string, message: string, options?: ErrorOptions) {
    super(message, options);
  }
}

const exceptionTypes = new Set(['Error', 'TypeError', 'ReferenceError', 'RangeError', 'SyntaxError', 'AbortError',
  'TimeoutError', 'NetworkError', 'NotSupportedError', 'OperationError', 'InvalidStateError', 'DataError']);

export function exceptionType(error: unknown) {
  if (!(error instanceof Error)) return 'NonError';
  return exceptionTypes.has(error.name) ? error.name : 'Error';
}

export function sampleSuccess(requestId: string) {
  return requestId.startsWith('0');
}
