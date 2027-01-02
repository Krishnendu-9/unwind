import { createServer, type AddressInfo } from 'node:net';
import { GenericContainer, Wait } from 'testcontainers';

// Version 2.44.0.
const IMAGE =
  'ghcr.io/dexidp/dex@sha256:5d0656fce7d453c0e3b2706abf40c0d0ce5b371fb0b73b3cf714d05f35fa5f86';

export const PERSON = { email: 'asha@example.test', password: 'password' };

export interface Dex {
  issuer: string;
  client: { id: string; secret: string };
  stop: () => Promise<void>;
}

/** Addresses are part of what both sides agree on, so they have to be known before either starts. */
export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** Dex is an identity provider that many companies use. Here it knows one made-up person. */
export async function startDex(address: string): Promise<Dex> {
  const port = await freePort();
  const issuer = `http://127.0.0.1:${port}/dex`;
  const client = { id: 'unwind', secret: 'a made-up secret for tests' };
  const config = {
    issuer,
    storage: { type: 'memory' },
    web: { http: '0.0.0.0:5556' },
    oauth2: { skipApprovalScreen: true },
    enablePasswordDB: true,
    staticClients: [{ ...client, name: 'Unwind', redirectURIs: [`${address}/sign-in/back`] }],
    staticPasswords: [
      {
        email: PERSON.email,
        // Of the word "password", from Dex's own example.
        hash: '$2a$10$2b2cU8CPhOTaGrs1HRQuAueS7JTT5ZHsHSzYiFPm1leZck7Mc8T4W',
        username: 'asha',
        userID: '08a8684b-db88-4b73-90a9-3cd1661f5466',
      },
    ],
  };
  const container = await new GenericContainer(IMAGE)
    .withExposedPorts({ container: 5556, host: port })
    // JSON is YAML too.
    .withCopyContentToContainer([{ content: JSON.stringify(config), target: '/etc/dex/test.yaml' }])
    .withCommand(['dex', 'serve', '/etc/dex/test.yaml'])
    .withWaitStrategy(Wait.forHttp('/dex/.well-known/openid-configuration', 5556))
    .start();
  return {
    issuer,
    client,
    stop: async () => {
      await container.stop();
    },
  };
}
