import { afterAll, beforeAll, expect, it } from 'vitest';
import { startTarget, type Target } from './target.js';

// Version 2.17.1.
const ZAP =
  'ghcr.io/zaproxy/zaproxy@sha256:fe2488fefce791fb4cb8588a19b0a3b055f50c66fb6fb729e0f91e3a2c9d88d8';

/** What ZAP would only like somebody to look at, by the number of its rule. We did. */
const SEEN = {
  10027: 'The word it found is in the drawing of an icon',
  10049: 'The files of the page are the same for everyone, and what the API says is never stored',
  10096: 'The number in /metrics that looks like a time is one',
  10106: 'HTTPS comes from the server in front, as SECURITY.md says',
  10109: 'It only says that the page uses scripts',
  90003: 'The scripts come from the same server as the page',
  100001: 'It expected JSON at /, where the page is',
};

/** ZAP reads this from its own folder. Everything that isn't here makes it fail, also a hint. */
const rules = {
  target: '/zap/wrk/rules.tsv',
  content: Object.entries(SEEN)
    .map(([rule, why]) => `${rule}\tIGNORE\t(${why})\n`)
    .join(''),
};

let target: Target;

beforeAll(async () => {
  target = await startTarget();
});

afterAll(async () => {
  await target.stop();
});

it('lets ZAP find nothing in the API, signed in as an admin', async () => {
  await target.attackWith(
    ZAP,
    [
      ...['zap-api-scan.py', '-t', `${target.address}/openapi.json`, '-f', 'openapi'],
      ...['-c', 'rules.tsv'],
    ],
    { files: [rules], env: { ZAP_AUTH_HEADER_VALUE: `Bearer ${target.token}` } },
  );
  // Otherwise it only saw that it isn't signed in.
  expect(target.answered.get(200)).toBeGreaterThan(50);
});

it('lets ZAP find nothing on the page', async () => {
  await target.attackWith(ZAP, ['zap-baseline.py', '-t', target.address, '-c', 'rules.tsv'], {
    files: [rules],
  });
});
