import type { PreviewView } from '@unwind/core';
import type { ActionList, ApplyRequest, ApplyResponse, Me } from '@unwind/server';

/** Who is using the page. Kept until the browser tab is closed. */
export interface Session extends Me {
  token: string;
}

export const WRONG_TOKEN = 'This access token is not right.';

/** The server explained why it can't do this. */
export class RefusedError extends Error {}

/** An undo was asked for, and nobody knows whether it happened. */
export class UnknownOutcomeError extends Error {}

export interface Api {
  listActions: (filter: { before?: number; actor?: string }) => Promise<ActionList>;
  preview: (id: number) => Promise<PreviewView>;
  apply: (id: number, request: ApplyRequest) => Promise<ApplyResponse>;
}

const NO_ANSWER = "The server doesn't answer. Is it still running?";

function request(token: string, method: string, path: string, body?: object): Promise<Response> {
  return fetch(`/api${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body && { 'content-type': 'application/json' }),
    },
    ...(body && { body: JSON.stringify(body) }),
  });
}

/** Finds out whose token this is. */
export async function signIn(token: string): Promise<Session> {
  let reply: Response;
  try {
    reply = await request(token, 'GET', '/me');
  } catch {
    throw new RefusedError(NO_ANSWER);
  }
  if (reply.status === 401) {
    throw new RefusedError(WRONG_TOKEN);
  }
  return reply.ok ? { ...((await reply.json()) as Me), token } : refuse(reply);
}

/** `onSignedOut` is called when the server doesn't accept the token any more. */
export function createApi({ token }: Session, onSignedOut: () => void): Api {
  async function send(method: string, path: string, body?: object): Promise<Response> {
    const reply = await request(token, method, path, body);
    if (reply.status === 401) {
      onSignedOut();
    }
    return reply;
  }

  async function ask<T>(method: string, path: string): Promise<T> {
    let reply: Response;
    try {
      reply = await send(method, path);
    } catch {
      throw new RefusedError(NO_ANSWER);
    }
    return reply.ok ? ((await reply.json()) as T) : refuse(reply);
  }

  return {
    listActions: ({ before, actor }) => {
      const query = new URLSearchParams();
      if (before !== undefined) {
        query.set('before', String(before));
      }
      if (actor) {
        query.set('actor', actor);
      }
      return ask('GET', `/actions?${query.toString()}`);
    },
    preview: (id) => ask('POST', `/actions/${id}/plan`),
    apply: async (id, approved) => {
      let reply: Response;
      let answer: Partial<ApplyResponse>;
      try {
        reply = await send('POST', `/actions/${id}/apply`, approved);
        // The database can also stop answering just after it has saved everything.
        if (reply.status >= 500) {
          throw new UnknownOutcomeError();
        }
        answer = (await reply.clone().json()) as Partial<ApplyResponse>;
      } catch {
        throw new UnknownOutcomeError();
      }
      return answer.result ? { ...answer, result: answer.result } : refuse(reply);
    },
  };
}

async function refuse(reply: Response): Promise<never> {
  const body = (await reply.json().catch(() => ({}))) as { error?: string };
  throw new RefusedError(body.error ?? `The server answered with an error (${reply.status}).`);
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
