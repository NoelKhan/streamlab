import createClient from 'openapi-fetch';
import type { paths } from './schema';

/** The one API client. `/api` is same-origin (Next rewrites it to the backend), so the session cookie rides along. */
export const api = createClient<paths>({ baseUrl: '', credentials: 'same-origin' });

type ErrorBody = { error?: { message?: string } } | undefined;

/** A readable message from an openapi-fetch `error` value. */
export function errorMessage(error: unknown, fallback = 'Something went wrong'): string {
  return (error as ErrorBody)?.error?.message ?? fallback;
}
