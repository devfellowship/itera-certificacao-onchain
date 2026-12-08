import { defineConfig } from '@playwright/test'

/**
 * Browser e2e of the web2 client (plan 20261015-testmyagent-web2-client, task T13).
 * It tests the DEPLOYED site (default https://testmyagent.com), not a local build.
 *
 * Environment (values are never printed; CI passes them as masked secrets):
 *   E2E_WEB2_URL        site origin (default production)
 *   E2E_DFL_ACCESS_TOKEN  15 minute DFL access token of the smoke user. CI gets it from the DFL token broker by
 *                       GitHub OIDC (`.github/workflows/web2-e2e.yml`); a local run mints it with the broker
 *                       (`broker-token.mjs --slug smoke`). No password: the specs sign in through
 *                       POST /auth/dfl/exchange (`helpers.ts`).
 *   E2E_OPENROUTER_KEY  capped OpenRouter key for the free run (free-run.spec.ts only)
 *   E2E_MODEL           model id for the free run (default deepseek/deepseek-v4.1-flash, the cheapest in /models)
 *   E2E_TASK_NAME       task name to pick (default "Duplicate settlement webhook")
 *   E2E_CHROME          path of a Chrome binary (default: Playwright's Chromium)
 *   E2E_API_URL         optional TMA API base for studio.spec.ts (default: read from the bundle's GET /eval-cases)
 */
export default defineConfig({
  testDir: '.',
  // One DFL exchange for the whole run, before any worker starts (the access token lives 15 minutes).
  globalSetup: './global-setup.ts',
  testMatch: '*.spec.ts',
  // The two specs share one smoke user and its daily quota: run them one after the other.
  workers: 1,
  fullyParallel: false,
  retries: 0,
  // A free run takes about 6 minutes; the spec waits up to 15.
  timeout: 20 * 60 * 1000,
  expect: { timeout: 15_000 },
  reporter: [['list'], ['json', { outputFile: 'report/results.json' }], ['html', { outputFolder: 'report/html', open: 'never' }]],
  outputDir: 'report/artifacts',
  use: {
    baseURL: process.env.E2E_WEB2_URL || 'https://testmyagent.com',
    // No trace and no video: the specs hold a session token and type an API key.
    trace: 'off',
    video: 'off',
    screenshot: 'off',
    launchOptions: process.env.E2E_CHROME ? { executablePath: process.env.E2E_CHROME } : {},
  },
})
