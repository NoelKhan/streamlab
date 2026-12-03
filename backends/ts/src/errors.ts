export type ErrorCode =
  | 'validation_error'
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'rate_limited'
  | 'internal';

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export const errors = {
  validation: (message: string) => new ApiError(400, 'validation_error', message),
  unauthorized: (message = 'authentication required') => new ApiError(401, 'unauthorized', message),
  forbidden: (message = 'forbidden') => new ApiError(403, 'forbidden', message),
  notFound: (message = 'not found') => new ApiError(404, 'not_found', message),
  conflict: (message: string) => new ApiError(409, 'conflict', message),
  rateLimited: (message = 'too many requests') => new ApiError(429, 'rate_limited', message),
};
