import { expect, it } from 'vitest';
import { startTarget } from './target.js';

// Version 4.36.5.
const SCHEMATHESIS =
  'schemathesis/schemathesis@sha256:99257264f68626e01d55a07478fc8a58f4f6a4a09d1899c1ddc5a98fb3239ba4';

/**
 * Everything is checked but this. Somebody who is signed in hears 404 for a method that an address
 * doesn't have, and not which others it has. And a request can be written well and still name a
 * table, a rule or a question that isn't there, which a description can't say.
 */
const ON_PURPOSE = 'unsupported_method,allow_header_conformance,positive_data_acceptance';

it('answers as it says it does, whatever Schemathesis sends', async () => {
  const target = await startTarget();
  try {
    await target.attackWith(SCHEMATHESIS, [
      ...['schemathesis', 'run', `${target.address}/openapi.json`],
      ...['--header', `Authorization: Bearer ${target.token}`],
      ...[
        '--checks',
        'all',
        '--exclude-checks',
        ON_PURPOSE,
        '--max-examples',
        '100',
        '--workers',
        '2',
        '--no-color',
      ],
    ]);
    expect(target.answered.get(200)).toBeGreaterThan(50);
  } finally {
    await target.stop();
  }
});
