import { findAccount, findCompanyAccount, ROLES, type FoundAccount, type Role } from '@unwind/core';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import type { ErrorResponse } from './api.js';
import { isFromPage, type CompanyDoor } from './company-sign-in.js';
import { Limiter, networkOf, Tries, type Outcome } from './limits.js';
import type { Metrics, RefusalReason } from './metrics.js';

/** Wrong tokens that an address may send within a minute before it has to wait. */
const MAX_WRONG_TOKENS = 10;

/** Requests that an account may send within a minute, from wherever. */
const MAX_REQUESTS = 300;

/** Requests with a right token that an address may send within a minute. An office can share one. */
const MAX_REQUESTS_OF_ADDRESS = 1_200;

/** How many requests may come within a minute. */
export interface RequestLimits {
  /** From one account, wherever it is used. 300 unless given. */
  account?: number;
  /** From all accounts at one address. 1,200 unless given. */
  address?: number;
}

/** Different tokens from one address that may wait for others to be looked up. */
const MAX_WAITING = 300;

/** Reports about wrong tokens within a minute, so that nobody can fill the disk with them. */
const MAX_REPORTS = 100;

const accounts = new WeakMap<FastifyRequest, FoundAccount>();

export function isSignedIn(request: FastifyRequest): boolean {
  return accounts.has(request);
}

/** Null if nobody is signed in. */
export function nameOf(request: FastifyRequest): string | null {
  return accounts.get(request)?.name ?? null;
}

/** Whose request this is. Only for addresses behind the guard. */
export function accountOf(request: FastifyRequest): FoundAccount {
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
export function createGuard(
  pool: Pool,
  onWarning: (text: string) => void,
  metrics: Metrics,
  door: CompanyDoor | undefined,
  {
    account: eachAccount = MAX_REQUESTS,
    address: eachAddress = MAX_REQUESTS_OF_ADDRESS,
  }: RequestLimits,
): Hook {
  const wrongTokens = new Limiter(MAX_WRONG_TOKENS);
  const byAccount = new Limiter(eachAccount);
  const byAddress = new Limiter(eachAddress);
  const reports = new Limiter(MAX_REPORTS);
  const tries = new Tries(wrongTokens, MAX_WAITING);
  type Found = Outcome<FoundAccount | undefined>;
  const lookups = new Map<string, Promise<Found>>();

  const refuse = (
    reply: FastifyReply,
    reason: RefusalReason,
    tooMany: string,
    seconds: number,
  ): FastifyReply => {
    metrics.refused.add({ reason });
    const body: ErrorResponse = {
      error: `${tooMany}. Try again in ${seconds} ${seconds === 1 ? 'second' : 'seconds'}.`,
    };
    return reply.code(429).header('retry-after', seconds).send(body);
  };

  const report = (text: string): void => {
    if (reports.secondsToWait('all') === 0) {
      const last = reports.count('all') === MAX_REPORTS;
      onWarning(last ? `${text} No more of these are listed for a minute.` : text);
    }
  };

  async function lookUp(token: string, ip: string, caller: string): Promise<Found> {
    const found = await tries.run(
      caller,
      () => findAccount(pool, token),
      (account) => account === undefined,
    );
    const mistakes = found.status === 'done' ? found.mistakes : 0;
    if (mistakes > 0) {
      metrics.wrongTokens.add({});
    }
    if (mistakes === 1) {
      report(`A wrong access token came from ${ip}.`);
    } else if (mistakes === MAX_WRONG_TOKENS) {
      report(
        `${mistakes} wrong access tokens came from ${caller} within a minute. Its requests are refused for now.`,
      );
    }
    return found;
  }

  /** Asks once for requests with the same token at the same moment. A page often sends several. */
  function identify(token: string, ip: string, caller: string): Promise<Found> {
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
      return refuse(reply, 'wrong tokens', 'Too many wrong access tokens from this address', pause);
    }
    // Any web site can make a visitor's browser send requests here, but not with a token. If those
    // counted, it could lock its visitors out.
    const token = /^Bearer (\S.*)$/.exec(headers.authorization ?? '')?.[1];
    const found = token === undefined ? undefined : await identify(token, ip, caller);
    if (found?.status === 'too many mistakes') {
      return refuse(
        reply,
        'wrong tokens',
        'Too many wrong access tokens from this address',
        found.secondsToWait,
      );
    }
    if (found?.status === 'too many waiting') {
      return refuse(reply, 'requests', 'Too many requests from this address', 1);
    }
    // A cookie only counts for the page. Browsers also send it when another site asks them to.
    const signIn = token === undefined && isFromPage(request) ? door?.whoSent(request) : undefined;
    const account = signIn === undefined ? found?.result : await findCompanyAccount(pool, signIn);
    if (!account) {
      const body: ErrorResponse = {
        error:
          token === undefined && door
            ? 'You are not signed in.'
            : 'This access token is not right.',
      };
      return reply.code(401).send(body);
    }
    // Known, so it isn't a guess, and doesn't count as one.
    if (account.expired) {
      const body: ErrorResponse = {
        error: 'This access token has run out. Whoever manages the accounts can renew it.',
      };
      return reply.code(401).send(body);
    }
    const ownPause = byAccount.secondsToWait(account.name);
    if (ownPause > 0) {
      return refuse(reply, 'requests', 'Too many requests from this account', ownPause);
    }
    const wait = byAddress.secondsToWait(caller);
    if (wait > 0) {
      return refuse(reply, 'requests', 'Too many requests from this address', wait);
    }
    byAccount.count(account.name);
    byAddress.count(caller);
    accounts.set(request, account);
    return undefined;
  };
}
