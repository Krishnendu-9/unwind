import { build } from 'vite';

/** Builds the web page into its usual place, so that the tests never see an old one. */
export default async function setup(): Promise<void> {
  await build({ root: 'packages/web', logLevel: 'warn' });
}
