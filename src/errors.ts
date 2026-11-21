import type { ContentfulStatusCode } from 'hono/utils/http-status';

export type ErrorCode =
  'invalid_query' | 'invalid_color' | 'not_found' | 'rate_limited' | 'internal_error';

export interface ErrorDetail {
  param: string;
  message: string;
}

/** Thrown for failures the caller can fix. Anything else is a 500 and gets logged and reported. */
export class AppError extends Error {
  constructor(
    readonly status: ContentfulStatusCode,
    readonly code: ErrorCode,
    message: string,
    readonly details: ErrorDetail[] = [],
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export interface ErrorBody {
  error: {
    code: ErrorCode;
    message: string;
    details: ErrorDetail[];
    requestId: string;
  };
}

export function errorBody(
  code: ErrorCode,
  message: string,
  requestId: string,
  details: ErrorDetail[] = [],
): ErrorBody {
  return { error: { code, message, details, requestId } };
}
