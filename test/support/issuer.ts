import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { exportJWK, generateKeyPair, SignJWT, type JWTPayload } from 'jose';

export const CLIENT = { id: 'unwind', secret: 'a made-up secret for tests' };

/**
 * A small identity provider that says yes to everybody, and whose answers a test can spoil. It checks
 * what a real one would: the client's secret, PKCE, and that a code is only used once.
 */
export interface Issuer {
  url: string;
  /** What it says about the person who signs in next. */
  claims: JWTPayload;
  /** Signs with a key that it doesn't publish. */
  forged: boolean;
  /** How often somebody asked for tokens. */
  exchanges: number;
  /** Stops answering, or starts again. */
  broken: boolean;
  stop: () => Promise<void>;
}

async function bodyOf(request: IncomingMessage): Promise<URLSearchParams> {
  let text = '';
  for await (const part of request) {
    text += String(part);
  }
  return new URLSearchParams(text);
}

export async function startIssuer(): Promise<Issuer> {
  const keys = await generateKeyPair('RS256');
  const others = await generateKeyPair('RS256');
  const codes = new Map<string, { nonce: string; challenge: string; redirectUri: string }>();
  const issuer: Issuer = {
    url: '',
    claims: {},
    forged: false,
    exchanges: 0,
    broken: false,
    stop: () =>
      new Promise((resolve) => {
        server.close(() => {
          resolve();
        });
        server.closeAllConnections();
      }),
  };

  const exchange = async (request: IncomingMessage): Promise<object | undefined> => {
    const body = await bodyOf(request);
    const code = codes.get(body.get('code') ?? '');
    codes.delete(body.get('code') ?? '');
    const digest = await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(body.get('code_verifier') ?? ''),
    );
    if (
      code?.challenge !== Buffer.from(digest).toString('base64url') ||
      code.redirectUri !== body.get('redirect_uri') ||
      body.get('client_id') !== CLIENT.id ||
      body.get('client_secret') !== CLIENT.secret
    ) {
      return undefined;
    }
    const idToken = await new SignJWT({ nonce: code.nonce, ...issuer.claims })
      .setProtectedHeader({ alg: 'RS256', kid: 'one' })
      .setIssuer(issuer.url)
      .setAudience(issuer.claims.aud ?? CLIENT.id)
      .setSubject(issuer.claims.sub ?? 'somebody')
      .setIssuedAt()
      .setExpirationTime(issuer.claims.exp ?? '5m')
      .sign(issuer.forged ? others.privateKey : keys.privateKey);
    return { access_token: randomUUID(), token_type: 'bearer', id_token: idToken };
  };

  const answer = async (request: IncomingMessage, url: URL): Promise<object | string> => {
    if (url.pathname === '/.well-known/openid-configuration') {
      return {
        issuer: issuer.url,
        authorization_endpoint: `${issuer.url}/authorize`,
        token_endpoint: `${issuer.url}/token`,
        jwks_uri: `${issuer.url}/keys`,
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'],
        token_endpoint_auth_methods_supported: ['client_secret_post'],
      };
    }
    if (url.pathname === '/keys') {
      return { keys: [{ ...(await exportJWK(keys.publicKey)), kid: 'one', alg: 'RS256' }] };
    }
    if (url.pathname === '/authorize') {
      const code = randomUUID();
      const redirectUri = url.searchParams.get('redirect_uri') ?? '';
      codes.set(code, {
        nonce: url.searchParams.get('nonce') ?? '',
        challenge: url.searchParams.get('code_challenge') ?? '',
        redirectUri,
      });
      const back = new URL(redirectUri);
      back.searchParams.set('code', code);
      back.searchParams.set('state', url.searchParams.get('state') ?? '');
      return back.href;
    }
    issuer.exchanges += 1;
    return (await exchange(request)) ?? '';
  };

  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', issuer.url);
    void (issuer.broken ? Promise.resolve('') : answer(request, url)).then((reply) => {
      if (typeof reply === 'object') {
        response.setHeader('content-type', 'application/json').end(JSON.stringify(reply));
      } else if (reply !== '') {
        response.writeHead(302, { location: reply }).end();
      } else {
        response
          .writeHead(issuer.broken ? 500 : 400, { 'content-type': 'application/json' })
          .end(JSON.stringify({ error: 'invalid_grant' }));
      }
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  issuer.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return issuer;
}
