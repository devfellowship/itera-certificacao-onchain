import { createPublicKey, verify as cryptoVerify, type KeyObject } from "node:crypto";
import type { NextFunction, Request, RequestHandler, Response } from "express";
import type { IssuerSessionConfig } from "../config.js";
import type { UsersStore } from "../domain/users-store.js";
import type { FetchLike } from "./adapters/dfl.js";
import type { ActorType } from "./adapters/types.js";
import { issueSessionToken } from "./session.js";

/**
 * DFL tenant issuer sessions (plan 20261204-company-factory-tenants-sources-actions, A5.4 part 2,
 * A8.2). The DFL OS reads a company's API as the signed-in person: the tenant's keys service
 * (`dfl-tenant-keys`) signs a short ES256 JWT with `iss` = the tenant issuer, `aud` = this API,
 * `sub` = `dfl:<uuid>`, `role` = `authenticated`, optional `act.sub` (an agent acting for the
 * person), `jti`, `iat`, `exp` (at most 15 minutes). The public keys are at
 * `<issuer>/.well-known/jwks.json`.
 *
 * The guard only handles caller reads (`GET`/`HEAD`); any other method gets
 * `403 issuer_session_read_only` (writes will come later through actions, not this path). It
 * verifies the issuer token fail-closed and then replaces the bearer in memory with a TMA session
 * (`amr: "dfl"`, `act: "agent" | "human"`, `exp` = the issuer session's `exp`, at most 15 minutes)
 * minted by `issueSessionToken`. Every later guard (rate limits, account guard, IAM level guard, CLI
 * guard) and every route read that minted token exactly as today, so each route keeps filtering by
 * the person's principal (`dfl:<uuid>`) and the person sees what TMA shows them. The minted token
 * never leaves the process (it is not in any response).
 *
 * Decision: the old DFL-token path (`POST /auth/dfl/exchange`, the 24 h session) and the web3 path
 * do not change and run side by side with this path; a token that is not an ES256 token from the
 * configured issuer is passed through untouched, and `TMA_TENANT_ISSUER=off` turns the path off.
 * Neither the issuer token nor the minted token is ever logged or returned.
 */

export const ISSUER_JWKS_TIMEOUT_MS = 3_000;
export const ISSUER_JWKS_TTL_MS = 5 * 60_000;
export const ISSUER_JWKS_UNKNOWN_KID_REFRESH_MS = 30_000;
export const ISSUER_SESSION_MAX_TTL_SECONDS = 900;
const MAX_JTI_ENTRIES = 50_000;
const DFL_PRINCIPAL_RE = /^dfl:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface IssuerJwks {
  key(kid: string): Promise<KeyObject | null>;
}

export interface IssuerJwksOptions {
  url: string;
  fetch?: FetchLike;
  now?: () => number;
  ttlMs?: number;
}

/**
 * Public keys of the tenant issuer, cached for `ttlMs` (default 5 min). An unknown `kid` triggers
 * at most one more fetch per 30 s. A failed fetch (network, non-200, unreadable body) keeps the old
 * key set; a key that is not EC P-256 ES256 is ignored.
 */
export function createIssuerJwks(options: IssuerJwksOptions): IssuerJwks {
  const fetchImpl = options.fetch ?? ((input: string, init?: RequestInit) => globalThis.fetch(input, init));
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? ISSUER_JWKS_TTL_MS;
  let cached: { keys: Map<string, KeyObject>; fetchedAtMs: number } | null = null;
  let lastUnknownRefreshMs = Number.NEGATIVE_INFINITY;
  let inFlight: Promise<void> | null = null;

  async function refresh(): Promise<void> {
    const res = await fetchImpl(options.url, { method: "GET", signal: AbortSignal.timeout(ISSUER_JWKS_TIMEOUT_MS) });
    if (res.status !== 200) return;
    const body = (await res.json()) as unknown;
    if (body === null || typeof body !== "object" || Array.isArray(body)) return;
    const rawKeys = (body as { keys?: unknown }).keys;
    if (!Array.isArray(rawKeys)) return;
    const keys = new Map<string, KeyObject>();
    for (const jwk of rawKeys) {
      if (jwk === null || typeof jwk !== "object" || Array.isArray(jwk)) continue;
      const k = jwk as Record<string, unknown>;
      if (k.kty !== "EC" || k.crv !== "P-256" || k.alg !== "ES256") continue;
      if (typeof k.kid !== "string" || !k.kid) continue;
      if (k.use !== undefined && k.use !== "sig") continue;
      if (typeof k.x !== "string" || typeof k.y !== "string") continue;
      try {
        const key = createPublicKey({ key: { kty: "EC", crv: "P-256", x: k.x, y: k.y }, format: "jwk" });
        if (key.asymmetricKeyType !== "ec") continue;
        keys.set(k.kid, key);
      } catch {
        // A malformed key is ignored; the rest of the set stays usable.
      }
    }
    cached = { keys, fetchedAtMs: now() };
  }

  function refreshOnce(): Promise<void> {
    if (!inFlight) {
      inFlight = refresh()
        .catch(() => {
          // A failed fetch keeps the old set.
        })
        .finally(() => {
          inFlight = null;
        });
    }
    return inFlight;
  }

  return {
    async key(kid: string): Promise<KeyObject | null> {
      const at = now();
      if (cached && at - cached.fetchedAtMs < ttlMs) {
        const hit = cached.keys.get(kid);
        if (hit) return hit;
        if (at - lastUnknownRefreshMs < ISSUER_JWKS_UNKNOWN_KID_REFRESH_MS) return null;
        lastUnknownRefreshMs = at;
        await refreshOnce();
        return cached?.keys.get(kid) ?? null;
      }
      await refreshOnce();
      return cached?.keys.get(kid) ?? null;
    },
  };
}

export interface JtiStore {
  /** Records `jti` until `expSeconds`; false when the jti is already seen (a replay). */
  claim(jti: string, expSeconds: number): boolean;
}

/** In-memory single-use `jti` store: keeps each jti until its `exp`, then forgets it. */
export function createJtiStore(now: () => number = Date.now): JtiStore {
  const seen = new Map<string, number>();
  return {
    claim(jti: string, expSeconds: number): boolean {
      const nowSeconds = Math.floor(now() / 1000);
      for (const [key, exp] of seen) {
        if (exp <= nowSeconds) seen.delete(key);
      }
      if (seen.has(jti)) return false;
      if (seen.size >= MAX_JTI_ENTRIES) seen.clear();
      seen.set(jti, expSeconds);
      return true;
    },
  };
}

function decodeBase64Json(part: string): unknown {
  try {
    return JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * True when the token's header decodes with `alg: "ES256"` and its payload's `iss` equals
 * `issuer`. No signature check: only to route a token to the issuer session guard.
 */
export function isIssuerToken(token: string, issuer: string): boolean {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[0] || !parts[1]) return false;
  const header = decodeBase64Json(parts[0]);
  if (header === null || typeof header !== "object" || Array.isArray(header)) return false;
  if ((header as { alg?: unknown }).alg !== "ES256") return false;
  const payload = decodeBase64Json(parts[1]);
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return false;
  return (payload as { iss?: unknown }).iss === issuer;
}

export type IssuerSessionVerifyResult =
  | { ok: true; principalId: string; actorType: ActorType; agentId: string | null; expSeconds: number }
  | { ok: false; reason: string };

export interface IssuerSessionVerifyDeps {
  config: IssuerSessionConfig;
  jwks: { key(kid: string): Promise<KeyObject | null> };
  seen: JtiStore;
  nowMs?: number;
}

function fail(reason: string): { ok: false; reason: string } {
  return { ok: false, reason };
}

/**
 * Verifies one issuer session token fail-closed, in order: three parts; ES256 header with a `kid`;
 * payload `iss`; a key for `kid`; the ES256 signature (IEEE P1363); `aud`; integer `exp`/`iat`
 * (`exp > now`, `iat <= now + 60`, `exp - iat <= 900`); `role` = `authenticated`; a `dfl:<uuid>`
 * `sub`; and a fresh non-empty `jti` (claimed in `seen`). Never logs or returns the token.
 */
export async function verifyIssuerSession(token: string, deps: IssuerSessionVerifyDeps): Promise<IssuerSessionVerifyResult> {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) return fail("malformed");
  const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];
  const header = decodeBase64Json(headerPart);
  if (header === null || typeof header !== "object" || Array.isArray(header)) return fail("header");
  const head = header as { alg?: unknown; kid?: unknown };
  if (head.alg !== "ES256") return fail("alg");
  if (typeof head.kid !== "string" || head.kid.length === 0) return fail("kid");
  const payload = decodeBase64Json(payloadPart);
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return fail("payload");
  const claims = payload as Record<string, unknown>;
  if (deps.config.issuer === null || claims.iss !== deps.config.issuer) return fail("issuer");
  const key = await deps.jwks.key(head.kid);
  if (!key) return fail("key");
  let signatureOk = false;
  try {
    const signature = Buffer.from(signaturePart, "base64url");
    signatureOk = cryptoVerify("sha256", Buffer.from(`${headerPart}.${payloadPart}`), { key, dsaEncoding: "ieee-p1363" }, signature);
  } catch {
    signatureOk = false;
  }
  if (!signatureOk) return fail("signature");
  const aud = claims.aud;
  const audience = deps.config.audience;
  const audOk = typeof aud === "string" ? aud === audience : Array.isArray(aud) && aud.includes(audience);
  if (!audOk) return fail("audience");
  const exp = claims.exp;
  const iat = claims.iat;
  if (typeof exp !== "number" || !Number.isInteger(exp) || typeof iat !== "number" || !Number.isInteger(iat)) return fail("times");
  const nowSeconds = Math.floor((deps.nowMs ?? Date.now()) / 1000);
  if (!(exp > nowSeconds)) return fail("expired");
  if (!(iat <= nowSeconds + 60)) return fail("iat");
  if (!(exp - iat <= ISSUER_SESSION_MAX_TTL_SECONDS)) return fail("ttl");
  if (claims.role !== "authenticated") return fail("role");
  if (typeof claims.sub !== "string") return fail("subject");
  const principalId = claims.sub.toLowerCase();
  if (!DFL_PRINCIPAL_RE.test(principalId)) return fail("subject");
  if (typeof claims.jti !== "string" || claims.jti.length === 0) return fail("jti");
  if (!deps.seen.claim(claims.jti, exp)) return fail("jti_replayed");
  const act = claims.act;
  const actSub = act !== null && typeof act === "object" && !Array.isArray(act) ? (act as { sub?: unknown }).sub : undefined;
  const agentId = typeof actSub === "string" && actSub.length > 0 ? actSub : null;
  const actorType: ActorType = agentId !== null ? "agent" : "human";
  return { ok: true, principalId, actorType, agentId, expSeconds: exp };
}

export interface IssuerSessionGuardOptions {
  config: () => IssuerSessionConfig;
  users?: UsersStore;
  fetch?: FetchLike;
  now?: () => number;
}

function bearer(req: Request): string | null {
  const header = req.get("authorization");
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1]!.trim() : null;
}

/**
 * Express guard for issuer sessions on reads. A token that is not an ES256 issuer token for the
 * configured issuer passes through untouched (the HS256 TMA session, the DFL exchange and the web3
 * path are unchanged). A valid issuer session on GET/HEAD is verified, checked against
 * `users.disabled`, and its bearer is replaced in memory by a 15-minute TMA session with the
 * issuer's `exp`; non-read methods get `403 issuer_session_read_only`.
 */
export function createIssuerSessionGuard(options: IssuerSessionGuardOptions): RequestHandler {
  const now = options.now ?? Date.now;
  const seen = createJtiStore(now);
  let cachedJwks: { url: string; jwks: IssuerJwks } | null = null;

  function jwksFor(url: string | null): IssuerJwks | null {
    if (!url) return null;
    if (!cachedJwks || cachedJwks.url !== url) {
      cachedJwks = { url, jwks: createIssuerJwks({ url, fetch: options.fetch, now }) };
    }
    return cachedJwks.jwks;
  }

  return (req: Request, res: Response, next: NextFunction): void => {
    const config = options.config();
    const issuer = config.issuer;
    if (!issuer) {
      next();
      return;
    }
    const token = bearer(req);
    if (!token || !isIssuerToken(token, issuer)) {
      next();
      return;
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.status(403).json({ error: "issuer_session_read_only" });
      return;
    }
    const jwks = jwksFor(config.jwksUrl);
    void (async () => {
      const nowMs = now();
      let verified: IssuerSessionVerifyResult;
      try {
        if (!jwks) {
          res.status(401).json({ error: "invalid_issuer_session" });
          return;
        }
        verified = await verifyIssuerSession(token, { config, jwks, seen, nowMs });
      } catch {
        res.status(401).json({ error: "invalid_issuer_session" });
        return;
      }
      if (!verified.ok) {
        res.status(401).json({ error: "invalid_issuer_session" });
        return;
      }
      if (options.users) {
        let row;
        try {
          row = await options.users.get(verified.principalId);
        } catch {
          res.status(503).json({ error: "users_store_unavailable" });
          return;
        }
        if (row?.disabled === true) {
          res.status(403).json({ error: "account_disabled" });
          return;
        }
      }
      const ttlSeconds = verified.expSeconds - Math.floor(nowMs / 1000);
      const { token: sessionToken } = issueSessionToken(verified.principalId, nowMs, "dfl", undefined, verified.actorType, ttlSeconds);
      req.headers.authorization = `Bearer ${sessionToken}`;
      next();
    })();
  };
}
