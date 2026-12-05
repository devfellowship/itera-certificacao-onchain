import { exchangeSession, SESSION_ENV } from './helpers'

/**
 * One DFL exchange for the whole run, before any worker starts (see `webSession` in helpers.ts).
 * Skipped when `E2E_DFL_ACCESS_TOKEN` is unset: a spec that signs in then fails with the name of the missing variable,
 * and the specs that need no login (`task-tabs.spec.ts`) still run.
 */
export default async function globalSetup(): Promise<void> {
  if (!process.env.E2E_DFL_ACCESS_TOKEN) return
  process.env[SESSION_ENV] = JSON.stringify(await exchangeSession())
}
