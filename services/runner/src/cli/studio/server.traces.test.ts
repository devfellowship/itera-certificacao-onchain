// What the DFL OS reads from `tma studio serve` (task DFL-02BFF): a DFL tenant issuer session (ES256), `id` on the
// list rows and the record, and the steps and time rows. All synthetic.
import { generateKeyPairSync } from 'node:crypto';
import { rmSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkLogin } from './auth.js';
import { traceId } from './content.js';
import { buildFixture, FIXTURE_VARIANT, type FixtureVariant } from './fixture.js';
import { ALLOWED, fakeApi, issuerToken, OTHER, TENANT_ISSUER, webToken } from './fixture.test-helpers.js';
import { startStudioServer } from './server.js';

const FIXTURE_P = 'dfl:00000000-0000-4000-8000-0000000000f1';
const FX = FIXTURE_VARIANT;
const REAL: FixtureVariant = { ...FX, sidA: 'eeeeeeee-0000-4000-8000-00000000000e', sidB: 'ffffffff-0000-4000-8000-00000000000f', sidOutside: '99999999-0000-4000-8000-000000000009', subAgent: 'a0real0sub', identifier: 'REAL-00001', label: 'Realtree' };

const real = buildFixture(undefined, REAL);
const fix = buildFixture();
const MAIN = traceId(FX.sidA, null);
const SUB = traceId(FX.sidA, FX.subAgent);

const auth = () => ({ introspect: fakeApi(), tenantIssuer: TENANT_ISSUER, allowPrincipals: new Set([ALLOWED]), fixturePrincipals: new Set([FIXTURE_P]) });

let server: Server;
let base: string;
beforeAll(async () => {
  server = await startStudioServer(0, { sources: real, fixtureSources: fix, auth: auth(), allowOrigins: new Set() });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise((r) => server.close(r));
  rmSync(real.root, { recursive: true, force: true });
  rmSync(fix.root, { recursive: true, force: true });
});

async function call(path: string, token: string, method = 'GET'): Promise<{ status: number; body: any }> {
  const r = await fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${token}` } });
  return { status: r.status, body: await r.json() };
}
/** A new issuer session per request, as the DFL OS kernel does. */
const get = (path: string, sub = FIXTURE_P) => call(path, issuerToken(sub));

describe('DFL tenant issuer session', () => {
  it('an ES256 session that /auth/me accepts reads GET /v1/traces', async () => {
    const r = await get('/v1/traces', ALLOWED);
    expect(r.status).toBe(200);
    expect(r.body.rows[0].identifier).toBe('REAL-00001');
  });

  it('a session is used once: the second request with it is refused', async () => {
    const token = issuerToken(ALLOWED);
    expect((await call('/v1/traces', token)).status).toBe(200);
    expect(await call('/v1/traces', token)).toEqual({ status: 401, body: { error: 'invalid_session' } });
  });

  it('refuses another issuer, an expired session and ES256 when no issuer is set, without a network call', async () => {
    const d = auth();
    const other = await checkLogin(`Bearer ${issuerToken(ALLOWED, { iss: 'https://issuer.example.invalid/t/other' })}`, d);
    expect(other).toEqual({ ok: false, status: 401, reason: 'malformed_token' });
    const old = await checkLogin(`Bearer ${issuerToken(ALLOWED, { nowMs: Date.now() - 3600_000 })}`, d);
    expect(old).toEqual({ ok: false, status: 401, reason: 'expired_token' });
    const off = await checkLogin(`Bearer ${issuerToken(ALLOWED)}`, { ...d, tenantIssuer: null });
    expect(off).toEqual({ ok: false, status: 401, reason: 'malformed_token' });
    expect(d.introspect.calls).toBe(0);
  });

  it('refuses a session that /auth/me refuses (forged signature, disabled account)', async () => {
    const forged = issuerToken(ALLOWED, { privateKey: generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey });
    expect(await call('/v1/traces', forged)).toEqual({ status: 401, body: { error: 'invalid_session' } });
    const disabled = await checkLogin(`Bearer ${issuerToken(ALLOWED)}`, { ...auth(), introspect: fakeApi({ disabled: new Set([ALLOWED]) }) });
    expect(disabled).toEqual({ ok: false, status: 403, reason: 'account_refused' });
  });

  it('refuses a principal that is not allowed, and an API id that differs from the sub', async () => {
    expect(await get('/v1/traces', OTHER)).toEqual({ status: 403, body: { error: 'principal_not_allowed' } });
    const lying = async () => ({ status: 200, body: { id: OTHER } });
    const d = { ...auth(), introspect: lying, allowPrincipals: new Set([ALLOWED, OTHER]) };
    expect(await checkLogin(`Bearer ${issuerToken(ALLOWED)}`, d)).toEqual({ ok: false, status: 401, reason: 'invalid_session' });
  });

  it('is read-only: no case draft, no draft removal, no dry run; the web session is unchanged', async () => {
    const refused = { status: 403, body: { error: 'issuer_session_read_only' } };
    expect(await call('/v1/case-drafts', issuerToken(ALLOWED), 'POST')).toEqual(refused);
    expect(await call('/v1/case-drafts/some-case', issuerToken(ALLOWED), 'DELETE')).toEqual(refused);
    expect(await call('/grade/dry-run', issuerToken(ALLOWED), 'POST')).toEqual(refused);
    expect((await call('/v1/traces', webToken(ALLOWED))).status).toBe(200);
  });
});

describe('the rows of the OS sheet', () => {
  it('list rows and the record carry id = trace_id', async () => {
    const list = await get('/v1/traces');
    expect(list.body.rows.length).toBe(4);
    for (const row of list.body.rows) expect(row.id).toBe(row.trace_id);
    for (const key of [MAIN, FX.sidA]) {
      const r = await get(`/v1/traces/${key}`);
      expect(r.status).toBe(200);
      expect(r.body.id).toBe(MAIN);
      expect(r.body.trace_id).toBe(MAIN);
    }
  });

  it('steps of FIXTURE-00001: main run first, then the subagent, one first_failure', async () => {
    const r = await get(`/v1/traces/${MAIN}/steps`);
    expect(r.status).toBe(200);
    expect(r.body.total).toBe(3);
    expect(r.body.rows.map((x: any) => [x.run, x.seq, x.ok, x.first_failure])).toEqual([
      ['main', 0, true, false],
      ['main', 1, true, false],
      [FX.subAgent, 0, false, true],
    ]);
    expect(r.body.rows[0]).toMatchObject({ id: `${MAIN}-0`, step: 'other', target: 'npm', duration_ms: 10 });
    const sub = await get(`/v1/traces/${SUB}/steps`);
    expect(sub.body.rows.map((x: any) => [x.run, x.first_failure])).toEqual([[FX.subAgent, true]]);
  });

  it('time gives the categories of the run', async () => {
    const r = await get(`/v1/traces/${SUB}/time`);
    expect(r.status).toBe(200);
    // The subagent run: 2 s of wall time, one test call of 10 ms.
    expect(r.body.rows).toEqual([
      { id: 'between', trace_id: SUB, category: 'Between calls', calls: 0, duration_ms: 1990, pct: 100, share: 1 },
      { id: 'test', trace_id: SUB, category: 'Tests', calls: 1, duration_ms: 10, pct: 1, share: 0.01 },
    ]);
    const main = await get(`/v1/traces/${MAIN}/time`);
    expect(main.body.rows).toEqual([{ id: 'test', trace_id: MAIN, category: 'Tests', calls: 2, duration_ms: 20, pct: 100, share: 1 }]);
  });

  it('a fixture principal reads only the fixture tree; a bad id is refused', async () => {
    const realId = traceId(REAL.sidA, null);
    for (const view of ['steps', 'time']) {
      expect(await get(`/v1/traces/${realId}/${view}`)).toEqual({ status: 404, body: { error: 'trace_not_found' } });
      expect(await get(`/v1/traces/${FX.sidA}/${view}`)).toEqual({ status: 400, body: { error: 'bad_trace_id' } });
      expect((await get(`/v1/traces/${realId}/${view}`, ALLOWED)).status).toBe(200);
    }
  });
});
