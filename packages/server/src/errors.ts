import {
  ActionNotFoundError,
  describeError,
  HiddenRowsError,
  InvalidAnswersError,
  TooManyRowsError,
  UntrustedCodeError,
} from '@unwind/core';
import type { FastifyReply } from 'fastify';
import pg from 'pg';
import type { ErrorResponse } from './api.js';
import { BusyError } from './queue.js';

/** When to try again if too many are waiting. Most previews take much less than a second. */
const BUSY_SECONDS = 5;

/** Explains an error to the caller if it is about the request or the database. */
export function answerError(
  error: unknown,
  reply: FastifyReply,
  onError: (error: Error) => void,
): FastifyReply {
  const status = statusOf(error);
  if (status >= 500) {
    onError(error instanceof Error ? error : new Error(String(error)));
  }
  if (error instanceof BusyError) {
    void reply.header('retry-after', BUSY_SECONDS);
  }
  const body: ErrorResponse = {
    error:
      status === 500
        ? 'Something went wrong in the server. Its log says what.'
        : describeError(error),
  };
  return reply.code(status).send(body);
}

function statusOf(error: unknown): number {
  if (error instanceof ActionNotFoundError) {
    return 404;
  }
  if (error instanceof HiddenRowsError || error instanceof UntrustedCodeError) {
    return 403;
  }
  if (error instanceof InvalidAnswersError || error instanceof TooManyRowsError) {
    return 422;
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
  return 500;
}

/** Sorts by SQLSTATE. https://www.postgresql.org/docs/16/errcodes-appendix.html */
function statusOfDatabaseError(code: string, message: string): number {
  if (code === '23505') {
    return 409;
  }
  // An object that isn't there: Unwind itself, or something that the caller named.
  if (['3F000', '42P01', '42883', '42703'].includes(code)) {
    return message.includes('unwind') ? 503 : 400;
  }
  // P0001 is an explanation from one of Unwind's own functions. Class 22 is a value of the wrong
  // kind, 42601 and 42602 a name that isn't written properly.
  if (['P0001', '42601', '42602'].includes(code) || code.startsWith('22')) {
    return 400;
  }
  return 503;
}
