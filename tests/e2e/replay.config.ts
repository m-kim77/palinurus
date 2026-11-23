/**
 * Replays the Playwright specs that the automation tab exports (no extension,
 * no model): REPLAY_DIR=<folder with *.spec.ts> npx playwright test --config=tests/e2e/replay.config.ts
 */
import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: process.env.REPLAY_DIR ?? '.',
  testMatch: /.*\.spec\.ts/,
  timeout: 120_000,
  retries: 0,
  workers: 1,
  reporter: [['list']],
  use: { headless: true, actionTimeout: 15_000, navigationTimeout: 30_000 },
});
