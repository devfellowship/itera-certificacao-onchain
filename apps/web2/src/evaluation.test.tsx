// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Outlet, Route, Routes, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { saveSession } from './auth/sessionStorage'
import { DEFAULT_API_URL } from './config'
import { apiErrorMessage, UPGRADING_MESSAGE } from './lib/errors'
import { SessionProvider } from './auth/session'
import { MyEvaluationsPage } from './pages/MyEvaluationsPage'
import { NewEvaluationPage } from './pages/NewEvaluationPage'
import { RunningEvaluationPage } from './pages/RunningEvaluationPage'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// L15b: the hosted path is dormant in prod (web2 = ingested only, Tainan TG 23889). This file tests it with the switch ON.
vi.mock('./config', async (importOriginal) => ({ ...(await importOriginal<typeof import('./config')>()), HOSTED_RUNS_ENABLED: true }))

const KEY = ['sk-or-v1', 'T9SECRETKEYPART000000000000'].join('-')
const SESSION = { token: 'tma-session-token', user: { id: 'dfl:1', email: 'ana@example.com' } }
const EVAL_ID = '11111111-2222-4333-8444-555555555555'
const AGENT_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const TASK_ID = 'tttttttt-0000-4000-8000-000000000001'

let root: Root | undefined
let consoleSpies: Array<ReturnType<typeof vi.spyOn>> = []

beforeEach(() => {
  consoleSpies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}))
})

afterEach(() => {
  act(() => root?.unmount())
  root = undefined
  document.body.innerHTML = ''
  localStorage.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const flush = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0))
  })

async function waitFor(check: () => boolean, label: string, timeoutMs = 5000) {
  const end = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${label}`)
    await act(async () => {
      await new Promise((r) => setTimeout(r, 5))
    })
  }
}

function evaluationView(status: string, runStatus: string, score: number | null) {
  return {
    id: EVAL_ID,
    shortId: '11111111',
    slug: null,
    status,
    uiState: status === 'graded' ? 'graded' : status === 'cancelled' ? 'cancelled' : status === 'pending' ? 'queued' : 'running',
    paymentKind: 'free_byok',
    createdAt: '2026-10-15T10:00:00.000Z',
    elapsedMs: 1000,
    agent: { id: AGENT_ID, name: 'testmyagent-demo-agent', initials: 'TD', repo: 'devfellowship/testmyagent-demo-agent', commit: 'abc1234' },
    model: { id: 'openai/gpt-5-mini', release: null },
    taskCount: 1,
    tasks: [
      { runId: 'r1', slotRunId: 'r1', seq: 1, attempts: 1, taskId: TASK_ID, name: 'Fix the bug', slug: 'fix-the-bug', stage: runStatus === 'pass' ? 'graded' : runStatus === 'cancelled' ? 'cancelled' : runStatus === 'queued' ? 'queued' : 'grading', status: runStatus, phase: null, outcome: runStatus === 'pass' ? 'PASS' : null, score, testsPassed: score === null ? null : 4, testsTotal: score === null ? null : 5 },
    ],
    stages: [
      { key: 'contract', state: 'done', detail: null },
      { key: 'agent_calls', state: status === 'graded' ? 'done' : 'active', detail: null },
      { key: 'grading', state: status === 'graded' ? 'done' : 'wait', detail: null },
    ],
    events: [],
    proofs: [],
    isPublic: false,
    shareUrl: null,
    score,
    counts: { pass: runStatus === 'pass' ? 1 : 0, fail: 0, invalid: 0, review: 0, cancelled: 0, queued: 0, running: runStatus === 'running' ? 1 : 0 },
  }
}

type Handler = (url: string, init: RequestInit) => Response | Promise<Response>

function stubApi(overrides: Record<string, Handler> = {}) {
  let evalPolls = 0
  const routes: Record<string, Handler> = {
    'GET /github/sample-repos': () => json(200, { agents: ['devfellowship/testmyagent-demo-agent'], tasks: [] }),
    'GET /agents': () => json(200, { agents: [] }),
    'GET /tasks': () => json(200, { tasks: [{ id: TASK_ID, slug: 'fix-the-bug', name: 'Fix the bug', description: 'A bug fix task.', runnable: true, estMinutes: 5 }] }),
    'GET /models': () => json(200, { default: 'openai/gpt-5-mini', models: [{ id: 'openai/gpt-5-mini', label: 'GPT-5 mini' }, { id: 'anthropic/claude-x', label: null }] }),
    'POST /agents': () => json(201, { agent: { id: AGENT_ID, name: 'testmyagent-demo-agent', repoFullName: 'devfellowship/testmyagent-demo-agent', agentPath: '.', model: 'openai/gpt-5-mini', source: 'sample' } }),
    'POST /evaluations': () => json(202, { evaluationId: EVAL_ID, status: 'pending', paymentKind: 'free_byok', runs: [{ id: 'r1', taskId: TASK_ID, seq: 1 }] }),
    [`GET /evaluations/${EVAL_ID}`]: () => {
      evalPolls++
      return evalPolls < 2 ? json(200, evaluationView('in_progress', 'running', null)) : json(200, evaluationView('graded', 'pass', 87.5))
    },
    'GET /evaluations': () => json(200, { evaluations: [{ id: EVAL_ID, shortId: '11111111', agent: { id: AGENT_ID, name: 'demo', initials: 'DE', authorName: 'ana', isMine: true }, feeSol: '0', createdAt: '2026-10-15T10:00:00.000Z', tasks: [{ id: TASK_ID, slug: 'fix-the-bug', name: 'Fix the bug' }], counts: { pass: 1, fail: 0, invalid: 0 }, score: 87.5, status: 'graded', share: { kind: 'none', url: null } }], totals: { spentLamports: 0, spentSol: '0', usd: 0, counts: { all: 1, myAgents: 1, others: 0 } } }),
    ...overrides,
  }
  const fetchMock = vi.fn(async (input: string, init: RequestInit = {}) => {
    const url = new URL(input)
    const key = `${init.method ?? 'GET'} ${url.pathname}`
    const handler = routes[key]
    if (!handler) return json(404, { error: `no mock for ${key}` })
    return handler(input, init)
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

// MemoryRouter, not a data router: the data router builds a fetch `Request`, which jsdom's AbortSignal breaks.
const probe = { pathname: '' }
function LocationProbe() {
  probe.pathname = useLocation().pathname
  return null
}

function mountAt(path: string, signedIn = true) {
  if (signedIn) saveSession(SESSION)
  const c = document.createElement('div')
  document.body.appendChild(c)
  root = createRoot(c)
  act(() =>
    root!.render(
      <MemoryRouter initialEntries={[path]}>
        <LocationProbe />
        <Routes>
          <Route element={<SessionProvider><Outlet /></SessionProvider>}>
            <Route path="/evaluate" element={<NewEvaluationPage />} />
            <Route path="/evaluations" element={<MyEvaluationsPage />} />
            <Route path="/evaluations/:eid" element={<RunningEvaluationPage pollMs={10} />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    ),
  )
  return { c }
}

const q = (c: HTMLElement, id: string) => c.querySelector<HTMLElement>(`[data-testid="${id}"]`)

function typeKey(c: HTMLElement, value: string) {
  const input = c.querySelector<HTMLInputElement>('[data-testid="model-key-input"]')!
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  act(() => {
    setter.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

async function fillForm(c: HTMLElement) {
  await waitFor(() => q(c, 'agent-option') !== null, 'agent options')
  act(() => q(c, 'agent-option')!.click())
  act(() => q(c, 'task-option')!.click())
  typeKey(c, KEY)
}

function assertKeyNeverLogged() {
  for (const spy of consoleSpies) {
    for (const call of spy.mock.calls) expect(JSON.stringify(call)).not.toContain('T9SECRET')
  }
}

describe('web2 evaluation flow', () => {
  it('happy path: sample agent → task → key → start → running → graded with the score and no proof link', async () => {
    const fetchMock = stubApi()
    const { c } = mountAt('/evaluate')
    expect(q(c, 'login-dfl')).toBeNull()
    await fillForm(c)
    const start = c.querySelector<HTMLButtonElement>('[data-testid="start-evaluation"]')!
    expect(start.disabled).toBe(false)
    act(() => start.click())
    await waitFor(() => probe.pathname === `/evaluations/${EVAL_ID}`, 'navigation to the evaluation')

    const calls = fetchMock.mock.calls as unknown as Array<[string, RequestInit | undefined]>
    const agentCall = calls.find(([u, i]) => u === `${DEFAULT_API_URL}/agents` && i?.method === 'POST')!
    expect(JSON.parse(agentCall[1]!.body as string)).toMatchObject({ repoFullName: 'devfellowship/testmyagent-demo-agent', agentPath: '.', model: 'openai/gpt-5-mini', source: 'sample' })
    const evalCall = calls.find(([u, i]) => u === `${DEFAULT_API_URL}/evaluations` && i?.method === 'POST')!
    expect(JSON.parse(evalCall[1]!.body as string)).toEqual({ agentId: AGENT_ID, taskIds: [TASK_ID], modelApiKey: KEY })
    expect(new Headers(evalCall[1]!.headers).get('Authorization')).toBe(`Bearer ${SESSION.token}`)

    await waitFor(() => q(c, 'evaluation-status')?.dataset.status === 'graded', 'graded')
    expect(q(c, 'score-total')!.textContent).toBe('87.5')
    expect(q(c, 'run-score')!.textContent).toBe('87.5')
    expect(q(c, 'run-row')!.textContent).toContain('PASS')
    expect(q(c, 'evaluation-status')!.textContent).toBe('Graded')
    expect(q(c, 'cancel-evaluation')).toBeNull()
    const text = c.textContent!.toLowerCase()
    for (const word of ['proof', 'verify', 'nft', 'attestation', 'solana', 'wallet']) expect(text).not.toContain(word)
    expect(c.textContent).not.toMatch(/\bSOL\b/)
    for (const a of Array.from(c.querySelectorAll('a'))) expect(a.getAttribute('href')).not.toMatch(/proof|verify|nft|\/e\//)
    // The key is not in the page, the storage or the console.
    expect(c.textContent).not.toContain('T9SECRET')
    expect(JSON.stringify({ ...localStorage })).not.toContain('T9SECRET')
    assertKeyNeverLogged()
  })

  it('shows the running state with per-run status before the end, and stops polling at graded', async () => {
    // The run stays in progress until the test lets it finish: no timing race on a slow runner.
    let finished = false
    const fetchMock = stubApi({
      [`GET /evaluations/${EVAL_ID}`]: () => json(200, finished ? evaluationView('graded', 'pass', 87.5) : evaluationView('in_progress', 'running', null)),
    })
    const { c } = mountAt(`/evaluations/${EVAL_ID}`)
    await waitFor(() => q(c, 'evaluation-status') !== null, 'status')
    expect(q(c, 'evaluation-status')!.dataset.status).toBe('in_progress')
    expect(q(c, 'run-row')!.textContent).toContain('Grading')
    expect(q(c, 'evaluation-status')!.textContent).toBe('In progress')
    expect(q(c, 'score-total')).toBeNull()
    expect(q(c, 'cancel-evaluation')).not.toBeNull()
    finished = true
    await waitFor(() => q(c, 'evaluation-status')?.dataset.status === 'graded', 'graded')
    const polls = () => fetchMock.mock.calls.filter(([u]) => String(u).endsWith(`/evaluations/${EVAL_ID}`)).length
    const n = polls()
    await act(async () => {
      await new Promise((r) => setTimeout(r, 60))
    })
    expect(polls()).toBe(n)
    // Two waitFor calls of up to 5 s each: the 5 s default test limit cut this test on a slow CI runner
    // (main @ 39adfaf: 5056 ms; earlier runs 0.3 to 2.8 s).
  }, 15_000)

  it('cancel posts to the cancel route for the owner and returns to My evaluations', async () => {
    let cancelled = false
    const fetchMock = stubApi({
      [`GET /evaluations/${EVAL_ID}`]: () => json(200, cancelled ? evaluationView('cancelled', 'cancelled', null) : evaluationView('pending', 'queued', null)),
      [`POST /evaluations/${EVAL_ID}/cancel`]: () => {
        cancelled = true
        return json(200, { evaluationId: EVAL_ID, status: 'cancelled', cancelledRuns: 1, refund: null })
      },
    })
    vi.stubGlobal('confirm', () => true)
    const { c } = mountAt(`/evaluations/${EVAL_ID}`)
    await waitFor(() => q(c, 'cancel-evaluation') !== null, 'cancel button')
    act(() => q(c, 'cancel-evaluation')!.click())
    // The cancel button returns to My evaluations (as the apps/web page does).
    await waitFor(() => probe.pathname === '/evaluations', 'navigation to My evaluations')
    expect(fetchMock.mock.calls.some(([u, i]) => String(u).endsWith('/cancel') && (i as RequestInit).method === 'POST')).toBe(true)
  })

  const errorCases: Array<[string, number, Record<string, unknown>, string]> = [
    ['model_key_invalid', 422, { error: 'bad key', code: 'model_key_invalid' }, 'OpenRouter does not accept this key'],
    ['model_key_no_credit', 422, { error: 'no credit', code: 'model_key_no_credit' }, 'This key has no credit left'],
    ['model_key_required', 422, { error: 'required', code: 'model_key_required' }, 'Enter your OpenRouter API key'],
    ['quota_exceeded', 429, { error: 'quota_exceeded', code: 'quota_exceeded', resetAt: '2026-10-16T10:00:00.000Z', limit: 10, used: 10 }, 'You used your daily evaluation quota'],
    ['too_many_queued', 429, { error: 'too many', code: 'too_many_queued' }, 'maximum number of runs queued or running'],
    ['account_disabled', 403, { error: 'account_disabled' }, 'Your account is disabled'],
    ['schema_not_ready', 503, { error: 'database schema is not migrated yet (needs db/migrations/0019_x.sql)' }, 'Service is being upgraded'],
  ]

  for (const [name, status, body, message] of errorCases) {
    it(`renders the message for ${status} ${name} and keeps the key out of the console`, async () => {
      stubApi({ 'POST /evaluations': () => json(status, body) })
      const { c } = mountAt('/evaluate')
      await fillForm(c)
      act(() => c.querySelector<HTMLButtonElement>('[data-testid="start-evaluation"]')!.click())
      await waitFor(() => q(c, 'evaluation-error') !== null, 'error message')
      expect(q(c, 'evaluation-error')!.textContent).toContain(message)
      expect(probe.pathname).toBe('/evaluate')
      expect(c.textContent).not.toContain('T9SECRET')
      assertKeyNeverLogged()
    })
  }

  it('quota_exceeded shows the reset time', () => {
    const resetAt = '2026-10-16T10:00:00.000Z'
    expect(apiErrorMessage(429, { code: 'quota_exceeded', resetAt })).toContain(new Date(resetAt).toLocaleString())
    expect(apiErrorMessage(503, { error: 'schema_not_ready' })).toBe(UPGRADING_MESSAGE)
  })

  it('shows the upgrade message when the page data is not ready (503)', async () => {
    stubApi({ 'GET /tasks': () => json(503, { error: 'database schema is not migrated yet' }) })
    const { c } = mountAt('/evaluate')
    await waitFor(() => q(c, 'evaluation-error') !== null, 'error')
    expect(q(c, 'evaluation-error')!.textContent).toBe(UPGRADING_MESSAGE)
  })

  it('lists my evaluations with links to each one and no share link', async () => {
    stubApi()
    const { c } = mountAt('/evaluations')
    await waitFor(() => q(c, 'evaluation-row') !== null, 'rows')
    const link = q(c, 'evaluation-row')!.querySelector('a')!
    expect(link.getAttribute('href')).toBe(`/evaluations/${EVAL_ID}`)
    expect(q(c, 'evaluation-row')!.textContent).toContain('87.5')
    expect(c.textContent!.toLowerCase()).not.toContain('proof')
    expect(q(c, 'evaluations-list')).not.toBeNull()
    expect(q(c, 'status-graded')!.textContent).toBe('Graded')
    expect(c.textContent).not.toMatch(/\bSOL\b|wallet|fee/i)
  })

  it('shows the owner-authorized stored patch, changed files, results and download action', async () => {
    stubApi({
      [`GET /evaluations/${EVAL_ID}`]: () => json(200, evaluationView('graded', 'pass', 100)),
      'GET /runs/r1': () => json(200, {
        runId: 'r1', status: 'pass', phase: 'done', scoreTotal: 100, modelCostUsd: 0.1, actionsCount: 119,
        tests: { public: { passed: 20, total: 20 }, hidden: { passed: 5, total: 5 } },
        patchScope: { changedFiles: ['out/answers.json', 'out/report.md'], allowed: true },
        patch: 'diff --git a/out/report.md b/out/report.md\n+verified report',
        result: { state: 'finished', verdict: 'PASS', scored: true },
        evidence: { executorProfile: 'sandbox', environmentDigest: 'sha256:safe', contractDigest: 'sha256:contract', limitations: [] },
        errors: [], proof: null,
      }),
      'GET /runs/r1/actions': () => json(200, { runId: 'r1', afterSeq: 0, actions: [], hasMore: false, nextAfterSeq: 0 }),
    })
    const { c } = mountAt(`/evaluations/${EVAL_ID}`)
    await waitFor(() => q(c, 'artifact-preview') !== null, 'artifact preview')
    expect(q(c, 'artifacts-results')!.textContent).toContain('119 actions')
    expect(q(c, 'artifact-files')!.textContent).toContain('out/answers.json')
    expect(q(c, 'artifact-files')!.textContent).toContain('out/report.md')
    expect(q(c, 'artifact-preview')!.textContent).toContain('Download patch')
    expect(q(c, 'artifact-preview')!.textContent).toContain('verified report')
  })

  it('asks a signed-out user to log in, with one login button', () => {
    stubApi()
    const { c } = mountAt('/evaluate', false)
    expect(c.querySelectorAll('[data-testid="login-dfl"]')).toHaveLength(1)
    expect(q(c, 'start-evaluation')).toBeNull()
  })

  it('the start button stays disabled until an agent, a task and a key are set', async () => {
    stubApi()
    const { c } = mountAt('/evaluate')
    await waitFor(() => q(c, 'agent-option') !== null, 'agent options')
    const start = () => c.querySelector<HTMLButtonElement>('[data-testid="start-evaluation"]')!
    expect(start().disabled).toBe(true)
    act(() => q(c, 'agent-option')!.click())
    act(() => q(c, 'task-option')!.click())
    expect(start().disabled).toBe(true)
    typeKey(c, KEY)
    expect(start().disabled).toBe(false)
    await flush()
  })
})
