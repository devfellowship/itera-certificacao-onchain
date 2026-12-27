// Test helpers of `tma studio serve`. All synthetic: no real trace, task, repo or host text.
// A fake TMA API signs and checks HS256 tokens with a test-only key, as apps/api/src/auth/session.ts does.
import { createHmac, generateKeyPairSync, randomUUID, sign, timingSafeEqual, verify } from 'node:crypto';
import type { Introspect } from './auth.js';
import { FIXTURE_VARIANT } from './fixture.js';

const TEST_KEY = 'studio-fixture-key-not-a-secret';
export const ALLOWED = 'dfl:00000000-0000-4000-8000-000000000001';
export const OTHER = 'dfl:00000000-0000-4000-8000-000000000002';

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');

export function signToken(claims: Record<string, unknown>, key = TEST_KEY): string {
  const head = b64({ alg: 'HS256', typ: 'JWT' });
  const body = b64(claims);
  const sig = createHmac('sha256', key).update(`${head}.${body}`).digest('base64url');
  return `${head}.${body}.${sig}`;
}

export function webToken(sub = ALLOWED, nowMs = Date.now(), ttlS = 3600): string {
  const iat = Math.floor(nowMs / 1000);
  return signToken({ sub, amr: 'dfl', iat, exp: iat + ttlS, iss: 'itera-api' });
}

/** The test tenant issuer and its key pair, made at run time: no key is in the repo. */
export const TENANT_ISSUER = 'https://issuer.example.invalid/t/testmyagent';
const issuerKeys = generateKeyPairSync('ec', { namedCurve: 'P-256' });

/** A DFL tenant issuer session: ES256, one jti, 15 minutes by default. `privateKey` forges one. */
export function issuerToken(sub = ALLOWED, opts: { iss?: string; nowMs?: number; ttlS?: number; privateKey?: typeof issuerKeys.privateKey } = {}): string {
  const iat = Math.floor((opts.nowMs ?? Date.now()) / 1000);
  const head = b64({ alg: 'ES256', typ: 'JWT', kid: 'test' });
  const body = b64({ sub, iss: opts.iss ?? TENANT_ISSUER, iat, exp: iat + (opts.ttlS ?? 900), jti: randomUUID() });
  const signature = sign('sha256', Buffer.from(`${head}.${body}`), { key: opts.privateKey ?? issuerKeys.privateKey, dsaEncoding: 'ieee-p1363' });
  return `${head}.${body}.${signature.toString('base64url')}`;
}

/** A fake `GET /auth/me`: 200 {id} for a token with a valid test signature that has not expired, else 401. */
export function fakeApi(opts: { disabled?: Set<string> } = {}): Introspect & { calls: number } {
  const used = new Set<string>();
  const fn = Object.assign(async (token: string): Promise<{ status: number; body: Record<string, unknown> | null }> => {
    fn.calls++;
    const [h, p, s] = token.split('.');
    if ((JSON.parse(Buffer.from(h!, 'base64url').toString('utf8')) as { alg: string }).alg === 'ES256') {
      // As apps/api/src/auth/issuer-session.ts: signature, expiry, one use of the jti.
      const c = JSON.parse(Buffer.from(p!, 'base64url').toString('utf8')) as { sub: string; exp: number; jti: string };
      const signed = verify('sha256', Buffer.from(`${h}.${p}`), { key: issuerKeys.publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(s ?? '', 'base64url'));
      if (!signed || c.exp * 1000 <= Date.now() || used.has(c.jti)) return { status: 401, body: { error: 'invalid_issuer_session' } };
      used.add(c.jti);
      if (opts.disabled?.has(c.sub)) return { status: 403, body: { error: 'account_disabled' } };
      return { status: 200, body: { id: c.sub } };
    }
    const expected = createHmac('sha256', TEST_KEY).update(`${h}.${p}`).digest();
    const given = Buffer.from(s ?? '', 'base64url');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return { status: 401, body: { error: 'unauthorized' } };
    const claims = JSON.parse(Buffer.from(p!, 'base64url').toString('utf8')) as { sub: string; exp: number };
    if (claims.exp * 1000 <= Date.now()) return { status: 401, body: { error: 'unauthorized' } };
    if (opts.disabled?.has(claims.sub)) return { status: 403, body: { error: 'account_disabled' } };
    return { status: 200, body: { id: claims.sub, kind: 'dfl', wallet: claims.sub } };
  }, { calls: 0 });
  return fn;
}

// The synthetic tree itself lives in fixture.ts (also used by `tma studio fixture`).
export { buildFixture, FIXTURE_VARIANT } from './fixture.js';
export const SID_A = FIXTURE_VARIANT.sidA;
export const SID_B = FIXTURE_VARIANT.sidB;
export const SID_OUTSIDE = FIXTURE_VARIANT.sidOutside;
export const SUB_AGENT = FIXTURE_VARIANT.subAgent;
