import { findCompanyAccount, printable } from '@unwind/core';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import * as oidc from 'openid-client';
import type { Pool } from 'pg';
import type { ErrorResponse, SignInOptions } from './api.js';
import { Limiter, networkOf } from './limits.js';
import type { Metrics } from './metrics.js';
import { Sessions } from './sessions.js';

/** Where people sign in, if not with a token. Any provider that speaks OpenID Connect will do. */
export interface CompanySignIn {
  /** The provider's address, such as `https://accounts.google.com`. */
  issuer: string;
  /** What the provider calls this server. */
  clientId: string;
  /** Left out if the provider gave none. */
  clientSecret?: string;
  /** Where browsers reach this server, such as `https://unwind.example.com`. */
  address: string;
  /**
   * Which of the provider's facts says who somebody is. `email` unless given, and then the provider
   * has to say that it has checked the address.
   */
  claim?: string;
}

/** Sign-ins that an address may start or finish within a minute. Each one asks the provider. */
const MAX_TRIES = 30;

/** How long somebody may take at the provider, in seconds. */
const TIME_TO_SIGN_IN = 600;

/** How long the provider may take to answer, in seconds. */
const PATIENCE = 10;

/** The page sends this. Another site can't, because browsers ask this server first if it may. */
const PAGE_HEADER = 'x-unwind-page';

/** What the browser keeps until the person comes back. It is worth nothing to anyone else. */
interface Started {
  state: string;
  nonce: string;
  verifier: string;
}

export function isFromPage(request: FastifyRequest): boolean {
  return request.headers[PAGE_HEADER] === '1';
}

/** Finds out from the company who somebody is, and remembers it for a few hours. */
export class CompanyDoor {
  readonly #options: CompanySignIn;
  readonly #sessions = new Sessions();
  readonly #secure: boolean;
  #provider: Promise<oidc.Configuration> | undefined;

  constructor(options: CompanySignIn) {
    this.#options = options;
    this.#secure = new URL(options.address).protocol === 'https:';
  }

  /** What the company calls the person who sent this. Undefined if they aren't signed in. */
  whoSent(request: FastifyRequest): string | undefined {
    const secret = readCookie(request, this.#name('unwind'));
    return secret === undefined ? undefined : this.#sessions.use(secret);
  }

  async start(reply: FastifyReply): Promise<URL> {
    const provider = await this.#findProvider();
    const started: Started = {
      state: oidc.randomState(),
      nonce: oidc.randomNonce(),
      verifier: oidc.randomPKCECodeVerifier(),
    };
    // Lax, because the company's page sends the browser back here.
    this.#setCookie(
      reply,
      'unwind-start',
      encode(started),
      `SameSite=Lax; Max-Age=${TIME_TO_SIGN_IN}`,
    );
    return oidc.buildAuthorizationUrl(provider, {
      redirect_uri: new URL('/sign-in/back', this.#options.address).href,
      scope: 'openid email profile',
      state: started.state,
      nonce: started.nonce,
      code_challenge: await oidc.calculatePKCECodeChallenge(started.verifier),
      code_challenge_method: 'S256',
    });
  }

  /** Returns what the company calls the person. Throws if anything about its answer is wrong. */
  async finish(request: FastifyRequest, reply: FastifyReply): Promise<string> {
    const started = decode(readCookie(request, this.#name('unwind-start')));
    this.#setCookie(reply, 'unwind-start', '', 'SameSite=Lax; Max-Age=0');
    if (!started) {
      throw new Error('This browser has not started to sign in, or took too long');
    }
    const answer = new URL(request.url, this.#options.address);
    const tokens = await oidc.authorizationCodeGrant(await this.#findProvider(), answer, {
      expectedState: started.state,
      expectedNonce: started.nonce,
      pkceCodeVerifier: started.verifier,
      idTokenExpected: true,
    });
    const { claim = 'email' } = this.#options;
    const claims = tokens.claims();
    const signIn = claims?.[claim];
    if (typeof signIn !== 'string' || signIn === '') {
      throw new Error(`The company did not say what the ${claim} of this person is`);
    }
    if (claim === 'email' && claims?.email_verified !== true) {
      throw new Error('The company did not say that it has checked the email address');
    }
    return signIn;
  }

  letIn(reply: FastifyReply, signIn: string): void {
    // No age, so that it goes when the browser is closed. The server ends it sooner anyway.
    this.#setCookie(reply, 'unwind', this.#sessions.start(signIn), 'SameSite=Strict');
  }

  letOut(request: FastifyRequest, reply: FastifyReply): void {
    const secret = readCookie(request, this.#name('unwind'));
    if (secret !== undefined) {
      this.#sessions.end(secret);
    }
    this.#setCookie(reply, 'unwind', '', 'SameSite=Strict; Max-Age=0');
  }

  /** With this prefix, browsers refuse a cookie that came from another address of the company. */
  #name(name: string): string {
    return this.#secure ? `__Host-${name}` : name;
  }

  #setCookie(reply: FastifyReply, name: string, value: string, more: string): void {
    const secure = this.#secure ? 'Secure; ' : '';
    void reply.header(
      'set-cookie',
      `${this.#name(name)}=${value}; Path=/; HttpOnly; ${secure}${more}`,
    );
  }

  /** Asks the company once how it works. If that fails, the next person asks again. */
  #findProvider(): Promise<oidc.Configuration> {
    this.#provider ??= discover(this.#options).catch((error: unknown) => {
      this.#provider = undefined;
      throw error;
    });
    return this.#provider;
  }
}

async function discover({
  issuer,
  clientId,
  clientSecret,
}: CompanySignIn): Promise<oidc.Configuration> {
  const url = new URL(issuer);
  const extras = [
    // Checks the signature too, although the answer comes straight from the company.
    oidc.enableNonRepudiationChecks,
    // To try it out. The command line only allows this on the same computer.
    // eslint-disable-next-line @typescript-eslint/no-deprecated -- marked so that it stands out
    ...(url.protocol === 'http:' ? [oidc.allowInsecureRequests] : []),
  ];
  const found = await oidc.discovery(
    url,
    clientId,
    undefined,
    clientSecret === undefined ? oidc.None() : oidc.ClientSecretPost(clientSecret),
    { execute: extras, timeout: PATIENCE },
  );
  const ways = found.serverMetadata().token_endpoint_auth_methods_supported ?? [
    'client_secret_basic',
  ];
  if (clientSecret === undefined || ways.includes('client_secret_post')) {
    return found;
  }
  const basic = new oidc.Configuration(
    found.serverMetadata(),
    clientId,
    undefined,
    oidc.ClientSecretBasic(clientSecret),
  );
  basic.timeout = PATIENCE;
  for (const extra of extras) {
    extra(basic);
  }
  return basic;
}

function readCookie({ headers }: FastifyRequest, wanted: string): string | undefined {
  for (const pair of headers.cookie?.split(';') ?? []) {
    const [name, ...value] = pair.trim().split('=');
    if (name === wanted) {
      return value.join('=');
    }
  }
  return undefined;
}

function encode(started: Started): string {
  return Buffer.from(JSON.stringify(started)).toString('base64url');
}

/** The browser can send anything. Then the answer doesn't fit, which is noticed later. */
function decode(text: string | undefined): Started | undefined {
  try {
    const value = JSON.parse(Buffer.from(text ?? '', 'base64url').toString()) as Partial<Started>;
    const { state, nonce, verifier } = value;
    return typeof state === 'string' && typeof nonce === 'string' && typeof verifier === 'string'
      ? { state, nonce, verifier }
      : undefined;
  } catch {
    return undefined;
  }
}

/** The addresses outside the API that a browser goes to for signing in. */
export function addSignIn(
  app: FastifyInstance,
  pool: Pool,
  door: CompanyDoor | undefined,
  {
    onError,
    onWarning,
    metrics,
  }: {
    onError: (error: Error, requestId: string) => void;
    onWarning: (text: string) => void;
    metrics: Metrics;
  },
): void {
  app.get('/sign-in/options', (request, reply): SignInOptions => {
    void reply.header('cache-control', 'no-store');
    return { company: door !== undefined, signedIn: door?.whoSent(request) !== undefined };
  });
  if (!door) {
    return;
  }

  const tries = new Limiter(MAX_TRIES);
  const notTooOften = async (
    { ip }: FastifyRequest,
    reply: FastifyReply,
  ): Promise<FastifyReply | undefined> => {
    void reply.header('cache-control', 'no-store');
    const caller = networkOf(ip);
    const wait = tries.secondsToWait(caller);
    if (wait > 0) {
      metrics.refused.add({ reason: 'sign-ins' });
      const body: ErrorResponse = {
        error: `Too many sign-ins from this address. Try again in ${wait} seconds.`,
      };
      return reply.code(429).header('retry-after', wait).send(body);
    }
    tries.count(caller);
    return Promise.resolve(undefined);
  };
  const fail = (reply: FastifyReply, error: unknown, requestId: string): FastifyReply => {
    metrics.signIns.add({ result: 'failed' });
    onError(error instanceof Error ? error : new Error(String(error)), requestId);
    return reply.redirect('/#/sign-in/failed');
  };

  app.get('/sign-in/start', { onRequest: notTooOften }, async (request, reply) => {
    try {
      return await reply.redirect((await door.start(reply)).href);
    } catch (error) {
      return fail(reply, error, request.id);
    }
  });

  app.get('/sign-in/back', { onRequest: notTooOften }, async (request, reply) => {
    try {
      const signIn = await door.finish(request, reply);
      if (!(await findCompanyAccount(pool, signIn))) {
        metrics.signIns.add({ result: 'unknown' });
        onWarning(
          `${printable(signIn.slice(0, 200))} signed in with the company, but has no account here.`,
        );
        return await reply.redirect('/#/sign-in/unknown');
      }
      door.letIn(reply, signIn);
      metrics.signIns.add({ result: 'done' });
      return await reply.redirect('/');
    } catch (error) {
      return fail(reply, error, request.id);
    }
  });

  app.post('/sign-in/out', async (request, reply) => {
    if (!isFromPage(request)) {
      const body: ErrorResponse = { error: 'Only the page itself can do this.' };
      return reply.code(403).send(body);
    }
    door.letOut(request, reply);
    return reply.send({ signedIn: false });
  });
}
