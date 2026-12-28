import type { PreviewView } from '@unwind/core';
import type { ActionList, ApplyRequest, ApplyResponse } from '@unwind/server';

/** Who is using the page. Kept until the browser tab is closed. */
export interface Session {
  name: string;
  token: string;
}

/** The server explained why it can't do this. */
export class RefusedError extends Error {}

/** An undo was asked for, and nobody knows whether it happened. */
export class UnknownOutcomeError extends Error {}

export interface Api {
  listActions: (filter: { before?: number; actor?: string }) => Promise<ActionList>;
  preview: (id: number) => Promise<PreviewView>;
  apply: (id: number, request: Omit<ApplyRequest, 'actor'>) => Promise<ApplyResponse>;
}

/** `onSignedOut` is called when the server doesn't accept the token. */
export function createApi({ name, token }: Session, onSignedOut: () => void): Api {
  async function send(method: string, path: string, body?: object): Promise<Response> {
    const reply = await fetch(`/api${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body && { 'content-type': 'application/json' }),
      },
      ...(body && { body: JSON.stringify(body) }),
    });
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
      throw new RefusedError("The server doesn't answer. Is it still running?");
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
    apply: async (id, request) => {
      let reply: Response;
      let answer: Partial<ApplyResponse>;
      try {
        reply = await send('POST', `/actions/${id}/apply`, { ...request, actor: name });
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
