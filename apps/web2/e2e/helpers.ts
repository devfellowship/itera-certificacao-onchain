import { expect, test as base, type Page } from '@playwright/test'

/** Read a required variable. The error names the variable and never its value. */
export function requireEnv(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`missing environment variable ${name}`)
  return value
}

/**
 * `test` with assertion 2 of "verified in prod": zero `pageerror` events.
 * The listener is armed by the fixture BEFORE the spec calls `goto`, and the check runs after the spec.
 */
export const test = base.extend<{ pageErrors: string[] }>({
  pageErrors: [
    async ({ page }, use) => {
      const errors: string[] = []
      page.on('pageerror', (err) => errors.push(err.message))
      await use(errors)
      expect(errors, 'pageerror events').toEqual([])
    },
    { auto: true },
  ],
})

export { expect }

/** Assertion 1: the app root is mounted and not empty. */
export async function expectMounted(page: Page): Promise<void> {
  await expect(page.locator('#root')).not.toBeEmpty()
  await expect(page.locator('#root > *').first()).toBeVisible()
}

/** localStorage key of the web2 session (`apps/web2/src/auth/sessionStorage.ts`, SESSION_KEY). */
const SESSION_KEY = 'tma2.session'
/** The TMA API that web2 calls (`apps/web2/src/config.ts`, DEFAULT_API_URL). `E2E_API_URL` overrides it. */
const DEFAULT_API_URL = 'https://itera-agent-credentials-api.devfellowship.com'

interface WebSession {
  token: string
  user: { id: string; email: string }
}

/** Env var that `global-setup.ts` fills with the exchanged session (JSON), so every worker reuses ONE exchange. */
export const SESSION_ENV = 'E2E_WEB2_SESSION'

/**
 * Exchange the 15 minute DFL access token (`E2E_DFL_ACCESS_TOKEN`, issued by the DFL token broker through GitHub OIDC,
 * see `.github/workflows/web2-e2e.yml`) for a web2 session: `POST {API}/auth/dfl/exchange {dflToken}` ->
 * `{sessionToken, user}`, the same call that the web2 callback page makes. No password anywhere.
 * The error names the HTTP status only, never a token.
 */
export async function exchangeSession(): Promise<WebSession> {
  const dflToken = requireEnv('E2E_DFL_ACCESS_TOKEN')
  const apiUrl = (process.env.E2E_API_URL || DEFAULT_API_URL).replace(/\/+$/, '')
  let res: Response
  try {
    res = await fetch(`${apiUrl}/auth/dfl/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dflToken }),
    })
  } catch {
    throw new Error('POST /auth/dfl/exchange: network error')
  }
  if (res.status !== 200) throw new Error(`POST /auth/dfl/exchange answered HTTP ${res.status}`)
  const body = (await res.json().catch(() => null)) as {
    sessionToken?: unknown
    user?: { id?: unknown; email?: unknown }
  } | null
  if (
    !body ||
    typeof body.sessionToken !== 'string' ||
    !body.sessionToken ||
    typeof body.user?.id !== 'string' ||
    typeof body.user.email !== 'string'
  ) {
    throw new Error('POST /auth/dfl/exchange answered 200 without a session')
  }
  return { token: body.sessionToken, user: { id: body.user.id, email: body.user.email } }
}

/**
 * The session for this worker. `global-setup.ts` exchanges once, before any worker starts: the access token lives 15
 * minutes and Playwright restarts a worker after a failed test, so a per-worker exchange could meet an expired token.
 * Without the setup (a local run) the first call exchanges.
 */
async function webSession(): Promise<WebSession> {
  const stored = process.env[SESSION_ENV]
  if (stored) return JSON.parse(stored) as WebSession
  return exchangeSession()
}

/**
 * Sign the smoke user in on web2. The DFL access token goes through `POST /auth/dfl/exchange` in Node (the browser
 * never sees it, and no URL carries it), and the web2 session is stored where web2 keeps it (`tma2.session`).
 * The first leg of the federation handoff (the button to the DFL login page) is checked in `login.spec.ts`, with no
 * credential. The control is the signed-in e-mail in the nav, which web2 shows only for a session it accepted.
 */
export async function loginWithDfl(page: Page): Promise<string> {
  const session = await webSession()
  await page.goto('/')
  await expectMounted(page)
  await page.evaluate(([key, value]) => window.localStorage.setItem(key, value), [SESSION_KEY, JSON.stringify(session)])
  await page.goto('/')
  await expectMounted(page)
  await expect(page.getByTestId('nav-user-email')).toBeVisible({ timeout: 60_000 })
  return session.user.email
}
