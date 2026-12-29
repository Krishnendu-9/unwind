import { findAccount, ROLES, type Account, type Role } from '@unwind/core';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import type { ErrorResponse } from './api.js';
import { Limiter, networkOf } from './limits.js';

/** Wrong tokens that an address may send within a minute before it has to wait. */
const MAX_WRONG_TOKENS = 10;

/** Requests with a right token that an address may send within a minute. */
const MAX_REQUESTS = 300;

/** Reports about wrong tokens within a minute, so that nobody can fill the disk with them. */
const MAX_REPORTS = 100;

const accounts = new WeakMap<FastifyRequest, Account>();

/** Whose request this is. Only for addresses behind the guard. */
export function accountOf(request: FastifyRequest): Account {
  const account = accounts.get(request);
  if (!account) {
    throw new Error('Nobody has checked who sent this request');
  }
  return account;
}

type Hook = (request: FastifyRequest, reply: FastifyReply) => Promise<FastifyReply | undefined>;

/** Lets only accounts with this role, or a higher one, go on. */
export function needs(least: Role, toDoWhat: string): Hook {
  const enough = ROLES.slice(ROLES.indexOf(least));
  return async (request, reply) => {
    const { role } = accountOf(request);
    if (enough.includes(role)) {
      return Promise.resolve(undefined);
    }
    const body: ErrorResponse = {
      error: `Your account has the role ${role}. ${toDoWhat} needs ${enough.join(' or ')}.`,
    };
    return reply.code(403).send(body);
  };
}

/** Finds out who sent a request. Turns away strangers, and anyone who sends too many. */
export function createGuard(pool: Pool, onWarning: (text: string) => void): Hook {
  const wrongTokens = new Limiter(MAX_WRONG_TOKENS);
  const requests = new Limiter(MAX_REQUESTS);
  const reports = new Limiter(MAX_REPORTS);
  const lookups = new Map<string, Promise<Account | undefined>>();

  const refuse = (reply: FastifyReply, tooMany: string, seconds: number): FastifyReply => {
    const body: ErrorResponse = {
      error: `${tooMany} from this address. Try again in ${seconds} ${seconds === 1 ? 'second' : 'seconds'}.`,
    };
    return reply.code(429).header('retry-after', seconds).send(body);
  };

  const report = (text: string): void => {
    if (reports.secondsToWait('all') === 0) {
      const last = reports.count('all') === MAX_REPORTS;
      onWarning(last ? `${text} No more of these are listed for a minute.` : text);
    }
  };

  async function lookUp(token: string, ip: string, caller: string): Promise<Account | undefined> {
    // Counted before the database answers. Otherwise many guesses at the same moment would all be
    // looked up before the first one counts.
    const attempts = wrongTokens.count(caller);
    let account: Account | undefined;
    try {
      account = await findAccount(pool, token);
    } catch (error) {
      wrongTokens.takeBack(caller);
      throw error;
    }
    if (account) {
      wrongTokens.takeBack(caller);
    } else if (attempts === 1) {
      report(`A wrong access token came from ${ip}.`);
    } else if (attempts === MAX_WRONG_TOKENS) {
      report(
        `${attempts} wrong access tokens came from ${caller} within a minute. Its requests are refused for now.`,
      );
    }
    return account;
  }

  /** Asks once for requests with the same token at the same moment. A page often sends several. */
  function identify(token: string, ip: string): Promise<Account | undefined> {
    const caller = networkOf(ip);
    const key = JSON.stringify([caller, token]);
    let lookup = lookups.get(key);
    if (!lookup) {
      lookup = lookUp(token, ip, caller).finally(() => lookups.delete(key));
      lookups.set(key, lookup);
    }
    return lookup;
  }

  return async (request, reply) => {
    const { ip, headers } = request;
    const caller = networkOf(ip);
    // Comes before looking at the token. Otherwise a guesser would still find out which one is right.
    const pause = wrongTokens.secondsToWait(caller);
    if (pause > 0) {
      return refuse(reply, 'Too many wrong access tokens', pause);
    }
    // Any web site can make a visitor's browser send requests here, but not with a token. If those
    // counted, it could lock its visitors out.
    const token = /^Bearer (\S.*)$/.exec(headers.authorization ?? '')?.[1];
    const account = token === undefined ? undefined : await identify(token, ip);
    if (!account) {
      const body: ErrorResponse = { error: 'The access token is missing or wrong.' };
      return reply.code(401).send(body);
    }
    const wait = requests.secondsToWait(caller);
    if (wait > 0) {
      return refuse(reply, 'Too many requests', wait);
    }
    requests.count(caller);
    accounts.set(request, account);
    return undefined;
  };
}
