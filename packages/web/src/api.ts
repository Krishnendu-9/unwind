import type {
  ActionList,
  ApplyRequest,
  ApplyResponse,
  ErrorResponse,
  Me,
  PreviewResponse,
  SignInOptions,
} from '@unwind/server';

/** Who is using the page. Kept until the browser tab is closed. */
export interface Session extends Me {
  /** Null if the company's account was used. Then the browser has a cookie that no script can read. */
  token: string | null;
}

/** The server explained why it can't do this. */
export class RefusedError extends Error {}

/** An undo was asked for, and nobody knows whether it happened. */
export class UnknownOutcomeError extends Error {}

export interface Api {
  listActions: (filter: { before?: number; actor?: string }) => Promise<ActionList>;
  preview: (id: number) => Promise<PreviewResponse>;
  apply: (id: number, request: ApplyRequest) => Promise<ApplyResponse>;
}

/** Another site can't send this, so the server knows that the request comes from this page. */
const FROM_PAGE = { 'x-unwind-page': '1' };

const NO_ANSWER = "The server doesn't answer. Is it still running?";

function request(
  token: string | null,
  method: string,
  path: string,
  body?: object,
): Promise<Response> {
  return fetch(`/api${path}`, {
    method,
    headers: {
      ...(token === null ? FROM_PAGE : { authorization: `Bearer ${token}` }),
      ...(body && { 'content-type': 'application/json' }),
    },
    ...(body && { body: JSON.stringify(body) }),
  });
}

/** Whether the company's account can be used here, and whether this browser already did. */
export async function signInOptions(): Promise<SignInOptions> {
  const reply = await fetch('/sign-in/options');
  return reply.ok ? ((await reply.json()) as SignInOptions) : { company: false, signedIn: false };
}

/** Ends what the company's account started. A token has nothing to end. */
export async function signOut({ token }: Session): Promise<void> {
  if (token === null) {
    await fetch('/sign-in/out', { method: 'POST', headers: FROM_PAGE });
  }
}

/** Finds out whose token this is, or with null, who signed in with the company's account. */
export async function signIn(token: string | null): Promise<Session> {
  let reply: Response;
  try {
    reply = await request(token, 'GET', '/me');
  } catch {
    throw new RefusedError(NO_ANSWER);
  }
  return reply.ok ? { ...((await reply.json()) as Me), token } : refuse(reply);
}

/** `onSignedOut` is called with the reason when the server doesn't accept the token any more. */
export function createApi({ token }: Session, onSignedOut: (reason: string) => void): Api {
  async function send(method: string, path: string, body?: object): Promise<Response> {
    const reply = await request(token, method, path, body);
    if (reply.status === 401) {
      onSignedOut(await reasonOf(reply.clone()));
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
  throw new RefusedError(await reasonOf(reply));
}

async function reasonOf(reply: Response): Promise<string> {
  const { error, requestId } = (await reply.json().catch(() => ({}))) as Partial<ErrorResponse>;
  const reason = error ?? `The server answered with an error (${reply.status}).`;
  // Whoever reads the log of the server finds the reason with this number.
  return requestId === undefined ? reason : `${reason} (Request ${requestId})`;
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
