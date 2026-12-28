import { chromium, type Browser } from 'playwright-core';

/** Starts the Chrome or Edge that is installed on this computer. */
export async function openBrowser(): Promise<Browser> {
  const problems: string[] = [];
  for (const channel of ['chrome', 'msedge']) {
    try {
      return await chromium.launch({ channel });
    } catch (error) {
      problems.push(error instanceof Error ? error.message : String(error));
    }
  }
  throw new Error(`These tests need Chrome or Edge.\n${problems.join('\n')}`);
}
