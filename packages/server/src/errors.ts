import {
  ActionNotFoundError,
  describeError,
  HiddenRowsError,
  HiddenTablesError,
  InvalidAnswersError,
  TooManyRowsError,
  UntrustedCodeError,
} from '@unwind/core';
import type { FastifyReply, FastifyRequest } from 'fastify';
import pg from 'pg';
import type { ErrorResponse } from './api.js';
import { isSignedIn } from './guard.js';
import { BusyError } from './queue.js';

/** When to try again if too many are waiting. Most previews take much less than a second. */
const BUSY_SECONDS = 5;

/** What the database refuses to a user without the right for it. */
const INSUFFICIENT_PRIVILEGE = '42501';

/** SQLSTATE codes for a schema, table, function or column that isn't there. */
const MISSING = ['3F000', '42P01', '42883', '42703'];

/** A locked table, and a statement that took too long. */
const WAITED = ['55P03', '57014'];

/** Thrown when a preview was stopped because it kept others waiting. */
export class TooSlowError extends Error {
  constructor(seconds: number) {
    super(
      `This took longer than ${seconds} ${seconds === 1 ? 'second' : 'seconds'}, so it was stopped. Nothing was changed. The command line has no such limit.`,
    );
    this.name = 'TooSlowError';
  }
}

/** Explains an error to the caller if it is about the request or the database. */
export function answerError(
  error: unknown,
  request: FastifyRequest,
  reply: FastifyReply,
  onError: (error: Error, requestId: string) => void,
): FastifyReply {
  const signedIn = isSignedIn(request);
  // Until then, the only question is whose token it is, and nobody can ask that wrongly.
  const status = !signedIn && error instanceof pg.DatabaseError ? 503 : statusOf(error);
  if (status >= 500) {
    onError(error instanceof Error ? error : new Error(String(error)), request.id);
  }
  if (error instanceof BusyError) {
    void reply.header('retry-after', BUSY_SECONDS);
  }
  const body: ErrorResponse = {
    error: explain(error, status, signedIn),
    ...(status >= 500 && { requestId: request.id }),
  };
  return reply.code(status).send(body);
}

/**
 * The database's own words can hold its address, its name or its users. Nobody hears those from
 * here, and only someone who is signed in hears which right is missing.
 */
function explain(error: unknown, status: number, signedIn: boolean): string {
  if (status === 500) {
    return 'Something went wrong in the server. Its log says what.';
  }
  if (status !== 503 || error instanceof TooSlowError) {
    return describeError(error);
  }
  const { code = '', message } =
    error instanceof pg.DatabaseError ? error : { code: '', message: '' };
  // Unwind has words of its own for these, which say nothing about this database.
  const hasOwnWords =
    WAITED.includes(code) || (MISSING.includes(code) && message.includes('unwind'));
  return hasOwnWords || (signedIn && code === INSUFFICIENT_PRIVILEGE)
    ? describeError(error)
    : 'The database is not available right now. The log of the server says why.';
}

function statusOf(error: unknown): number {
  if (error instanceof ActionNotFoundError) {
    return 404;
  }
  if (
    error instanceof HiddenRowsError ||
    error instanceof HiddenTablesError ||
    error instanceof UntrustedCodeError
  ) {
    return 403;
  }
  if (error instanceof InvalidAnswersError || error instanceof TooManyRowsError) {
    return 422;
  }
  if (error instanceof TooSlowError) {
    return 503;
  }
  if (error instanceof pg.DatabaseError) {
    return statusOfDatabaseError(error.code ?? '', error.message);
  }
  if (typeof error === 'object' && error !== null) {
    // Fastify's own errors, such as a body that doesn't fit its description.
    if ('statusCode' in error && typeof error.statusCode === 'number' && error.statusCode < 500) {
      return error.statusCode;
    }
    // Node's network errors, such as ECONNREFUSED.
    if ('syscall' in error || error instanceof AggregateError) {
      return 503;
    }
  }
  // The database went away in the middle of something. The driver has no kind of error for that.
  if (error instanceof Error && /^Connection terminated/.test(error.message)) {
    return 503;
  }
  return 500;
}

/** Sorts by SQLSTATE. https://www.postgresql.org/docs/16/errcodes-appendix.html */
function statusOfDatabaseError(code: string, message: string): number {
  if (code === '23505') {
    return 409;
  }
  // An object that isn't there: Unwind itself, or something that the caller named.
  if (MISSING.includes(code)) {
    return message.includes('unwind') ? 503 : 400;
  }
  // P0001 is an explanation from one of Unwind's own functions. Class 22 is a value of the wrong
  // kind, 42601 and 42602 a name that isn't written properly.
  if (['P0001', '42601', '42602'].includes(code) || code.startsWith('22')) {
    return 400;
  }
  return 503;
}
