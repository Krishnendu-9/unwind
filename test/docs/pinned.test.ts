import { readdirSync, readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { postgresImage } from '../support/postgres.js';

const WORKFLOWS = '.github/workflows';
const read = (file: string): string => readFileSync(file, 'utf8');

it('names every GitHub action by its hash, because a tag can be moved', () => {
  const used = readdirSync(WORKFLOWS).flatMap((file) =>
    [...read(`${WORKFLOWS}/${file}`).matchAll(/uses: *(.+)/g)].map(([, name = '']) => name),
  );
  expect(used.length).toBeGreaterThan(5);
  expect(used.filter((name) => !/@[0-9a-f]{40} # v\d+\.\d+\.\d+$/.test(name))).toEqual([]);
});

it('names every Docker image by its hash, and tests the PostgreSQL that the demo uses', () => {
  const node = [...read('Dockerfile').matchAll(/^FROM (\S+)/gm)].map(([, image = '']) => image);
  expect(node.length).toBe(2);
  expect(new Set(node).size).toBe(1);
  expect(node[0]).toMatch(/@sha256:[0-9a-f]{64}$/);
  const ours = ['compose.yaml', 'demo/docker-compose.yml', 'demo/live/compose.yaml'];
  for (const file of [...ours, 'demo/monitoring/compose.yaml']) {
    if (ours.includes(file)) {
      expect(/image: (postgres\S+)/.exec(read(file))?.[1], file).toBe(postgresImage('16'));
    }
    for (const [, image = ''] of read(file).matchAll(/^ +image: (\S+)/gm)) {
      expect(image, file).toMatch(/^unwind-demo$|@sha256:[0-9a-f]{64}$/);
    }
  }
});
