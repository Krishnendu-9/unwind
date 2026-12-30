// Prints what CHANGELOG.md says about one version: node .github/release-notes.mjs v0.1.0
import { readFileSync } from 'node:fs';
import process from 'node:process';

const tag = process.argv[2] ?? '';
const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
if (tag !== `v${version}`) {
  throw new Error(`The tag is ${tag}, and package.json says ${version}`);
}
const parts = readFileSync('CHANGELOG.md', 'utf8').split(/^## /m);
const notes = parts.find((part) => part.startsWith(`${version} `));
if (!notes) {
  throw new Error(`CHANGELOG.md says nothing about ${version}`);
}
process.stdout.write(`${notes.slice(notes.indexOf('\n')).trim()}\n`);
