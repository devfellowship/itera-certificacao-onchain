import { generateKeyPairSync, randomUUID, sign, type KeyObject } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import { afterEach, describe, expect, it } from "vitest";
import { issuerSessionConfigFromEnv, type IssuerSessionConfig } from "../config.js";
import { FakeUsersStore } from "../domain/users-store.fake.js";
import type { FetchAnswer, FetchLike } from "./adapters/dfl.js";
import {
  createIssuerJwks,
  createIssuerSessionGuard,
  createJtiStore,
  isIssuerToken,
  verifyIssuerSession,
} from "./issuer-session.js";
import { requirePrincipal } from "./middleware.js";
import { verifyPrincipalToken } from "./principal.js";
import { issueSessionToken, verifySessionClaims } from "./session.js";

process.env.ITERA_SESSION_SECRET = "test-session-secret";

const ISSUER = "https://id.devfellowship.com/t/testmyagent";
const AUDIENCE = "https://itera-agent-credentials-api.devfellowship.com";
const JWKS_URL = `${ISSUER}/.well-known/jwks.json`;
const NOW_SEC = 1_800_000_000;
const NOW_MS = NOW_SEC * 1000;
const CONFIG: IssuerSessionConfig = { issuer: ISSUER, audience: AUDIENCE, jwksUrl: JWKS_URL };

interface IssuerKey {
  kid: string;
  privateKey: KeyObject;
  jwk: Record<string, unknown>;
}

function newIssuerKey(kid: string): IssuerKey {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" }) as Record<string, unknown>;
  return { kid, privateKey, jwk: { ...jwk, kid, alg: "ES256", use: "sig" } };
}

function signIssuerToken(key: IssuerKey, claims: Record<string, unknown>, header: Record<string, unknown> = {}): string {
  const h = Buffer.from(JSON.stringify({ alg: "ES256", typ: "JWT", kid: key.kid, ...header })).toString("base64url");
  const p = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const signature = sign("sha256", Buffer.from(`${h}.${p}`), { key: key.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url");
  return `${h}.${p}.${signature}`;
}

function claims(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    iss: ISSUER,
    aud: AUDIENCE,
    sub: `dfl:${randomUUID()}`,
    role: "authenticated",
    jti: randomUUID(),
    iat: NOW_SEC,
    exp: NOW_SEC + 900,
    ...over,
  };
}

function json(status: number, body: unknown): FetchAnswer {
  return { status, json: async () => body };
}

function jwksFetch(keys: () => unknown[], hits?: { count: number }): FetchLike {
  return async (url) => {
    if (url !== JWKS_URL) throw new Error(`unexpected url ${url}`);
    if (hits) hits.count += 1;
    return json(200, { keys: keys() });
  };
}

function decodePayload(token: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString("utf8")) as Record<string, unknown>;
}

let server: Server | null = null;

async function start(guardOptions: Parameters<typeof createIssuerSessionGuard>[0]): Promise<string> {
  const app = express();
  app.use(createIssuerSessionGuard(guardOptions));
  app.get("/agents", requirePrincipal, (req, res) => {
    const token = /^Bearer\s+(.+)$/i.exec((req.get("authorization") ?? "").trim())?.[1] ?? null;
    res.json({ principal: req.principal, token });
  });
  app.post("/agents", (_req, res) => res.json({ ok: true }));
  app.get("/echo", (req, res) => res.json({ auth: req.get("authorization") ?? null }));
  server = app.listen(0);
  await new Promise<void>((resolve) => server!.once("listening", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function stop(): Promise<void> {
  if (server) {
    await new Promise<void>((resolve, reject) => server!.close((err) => (err ? reject(err) : resolve())));
    server = null;
  }
}

afterEach(stop);

describe("DFL tenant issuer session (A5.4 part 2, A8.2)", () => {
  it("TMA API accepts a valid session and refuses a wrong audience and a repeated jti", async () => {
    const key = newIssuerKey("k1");
    const hits = { count: 0 };
    const fetchImpl = jwksFetch(() => [key.jwk], hits);
    const base = await start({ config: () => CONFIG, users: new FakeUsersStore(), fetch: fetchImpl, now: () => NOW_MS });

    const sub = `dfl:${randomUUID()}`;
    const token = signIssuerToken(key, claims({ sub }));
    const ok = await fetch(`${base}/agents`, { headers: { Authorization: `Bearer ${token}` } });
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as { principal: { id: string; kind: string; actorType: string }; token: string };
    expect(body.principal).toEqual({ id: sub, kind: "dfl", actorType: "human" });
    expect(body.token).not.toBe(token);
    expect(verifyPrincipalToken(body.token)?.id).toBe(sub);

    const replay = await fetch(`${base}/agents`, { headers: { Authorization: `Bearer ${token}` } });
    expect(replay.status).toBe(401);
    expect(await replay.json()).toEqual({ error: "invalid_issuer_session" });

    const wrongAudience = signIssuerToken(key, claims({ aud: "https://other.example" }));
    const wrong = await fetch(`${base}/agents`, { headers: { Authorization: `Bearer ${wrongAudience}` } });
    expect(wrong.status).toBe(401);
    expect(await wrong.json()).toEqual({ error: "invalid_issuer_session" });
    expect(hits.count).toBe(1);
  });

  it("a TMA session lasts at most 15 minutes and carries act", async () => {
    const key = newIssuerKey("k1");
    const fetchImpl = jwksFetch(() => [key.jwk]);
    const base = await start({ config: () => CONFIG, users: new FakeUsersStore(), fetch: fetchImpl, now: () => NOW_MS });

    const agentToken = signIssuerToken(key, claims({ act: { sub: "agent-actor-1" } }));
    const agentRes = await fetch(`${base}/agents`, { headers: { Authorization: `Bearer ${agentToken}` } });
    expect(agentRes.status).toBe(200);
    const agentBody = (await agentRes.json()) as { principal: { actorType: string }; token: string };
    const agentPayload = decodePayload(agentBody.token);
    expect(agentBody.principal.actorType).toBe("agent");
    expect(agentPayload.amr).toBe("dfl");
    expect(agentPayload.act).toBe("agent");
    expect(agentPayload.exp).toBe(NOW_SEC + 900);
    expect((agentPayload.exp as number) - (agentPayload.iat as number)).toBeLessThanOrEqual(900);
    expect(verifySessionClaims(agentBody.token)).toMatchObject({ amr: "dfl", act: "agent" });

    const humanToken = signIssuerToken(key, claims());
    const humanRes = await fetch(`${base}/agents`, { headers: { Authorization: `Bearer ${humanToken}` } });
    expect(humanRes.status).toBe(200);
    const humanBody = (await humanRes.json()) as { principal: { actorType: string }; token: string };
    const humanPayload = decodePayload(humanBody.token);
    expect(humanBody.principal.actorType).toBe("human");
    expect(humanPayload.amr).toBe("dfl");
    expect(humanPayload.act).toBe("human");
    expect((humanPayload.exp as number) - (humanPayload.iat as number)).toBeLessThanOrEqual(900);

    const shortToken = signIssuerToken(key, claims({ exp: NOW_SEC + 120 }));
    const shortRes = await fetch(`${base}/agents`, { headers: { Authorization: `Bearer ${shortToken}` } });
    expect(shortRes.status).toBe(200);
    const shortBody = (await shortRes.json()) as { token: string };
    expect(decodePayload(shortBody.token).exp).toBe(NOW_SEC + 120);

    const tooLong = signIssuerToken(key, claims({ exp: NOW_SEC + 901 }));
    const longRes = await fetch(`${base}/agents`, { headers: { Authorization: `Bearer ${tooLong}` } });
    expect(longRes.status).toBe(401);
    expect(await longRes.json()).toEqual({ error: "invalid_issuer_session" });
  });

  it("a token signed by the wrong key → 401", async () => {
    const published = newIssuerKey("k1");
    const attacker = newIssuerKey("k1");
    const base = await start({
      config: () => CONFIG,
      users: new FakeUsersStore(),
      fetch: jwksFetch(() => [published.jwk]),
      now: () => NOW_MS,
    });
    const token = signIssuerToken(attacker, claims());
    const res = await fetch(`${base}/agents`, { headers: { Authorization: `Bearer ${token}` } });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "invalid_issuer_session" });
  });

  it("an unknown kid triggers one JWKS refetch (rate limited to 30 s)", async () => {
    const k1 = newIssuerKey("k1");
    const k2 = newIssuerKey("k2");
    const k3 = newIssuerKey("k3");
    let keys: unknown[] = [k1.jwk];
    const hits = { count: 0 };
    const fetchImpl = jwksFetch(() => keys, hits);
    const base = await start({ config: () => CONFIG, users: new FakeUsersStore(), fetch: fetchImpl, now: () => NOW_MS });

    const first = signIssuerToken(k1, claims());
    expect((await fetch(`${base}/agents`, { headers: { Authorization: `Bearer ${first}` } })).status).toBe(200);
    expect(hits.count).toBe(1);

    keys = [k1.jwk, k2.jwk];
    const second = signIssuerToken(k2, claims());
    expect((await fetch(`${base}/agents`, { headers: { Authorization: `Bearer ${second}` } })).status).toBe(200);
    expect(hits.count).toBe(2);

    const third = signIssuerToken(k3, claims());
    const refused = await fetch(`${base}/agents`, { headers: { Authorization: `Bearer ${third}` } });
    expect(refused.status).toBe(401);
    expect(hits.count).toBe(2);
  });

  it("a POST with an issuer session → 403 issuer_session_read_only", async () => {
    const key = newIssuerKey("k1");
    const hits = { count: 0 };
    const base = await start({
      config: () => CONFIG,
      users: new FakeUsersStore(),
      fetch: jwksFetch(() => [key.jwk], hits),
      now: () => NOW_MS,
    });
    const token = signIssuerToken(key, claims());
    const res = await fetch(`${base}/agents`, { method: "POST", headers: { Authorization: `Bearer ${token}` } });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "issuer_session_read_only" });
    expect(hits.count).toBe(0);
  });

  it("a disabled user → 403 account_disabled (and a failing users store → 503)", async () => {
    const key = newIssuerKey("k1");
    const users = new FakeUsersStore();
    const dflUserId = randomUUID();
    const sub = `dfl:${dflUserId}`;
    await users.upsertDflLogin({ dflUserId, email: "ana@example.com", iamLevel: null });
    users.rows.get(sub)!.disabled = true;
    const base = await start({
      config: () => CONFIG,
      users,
      fetch: jwksFetch(() => [key.jwk]),
      now: () => NOW_MS,
    });
    const token = signIssuerToken(key, claims({ sub }));
    const res = await fetch(`${base}/agents`, { headers: { Authorization: `Bearer ${token}` } });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "account_disabled" });

    await stop();
    const failing = await start({
      config: () => CONFIG,
      users: {
        get: async () => {
          throw new Error("db down");
        },
        upsertDflLogin: async () => {
          throw new Error("unused");
        },
      },
      fetch: jwksFetch(() => [key.jwk]),
      now: () => NOW_MS,
    });
    const failingToken = signIssuerToken(key, claims({ sub: `dfl:${randomUUID()}` }));
    const unavailable = await fetch(`${failing}/agents`, { headers: { Authorization: `Bearer ${failingToken}` } });
    expect(unavailable.status).toBe(503);
    expect(await unavailable.json()).toEqual({ error: "users_store_unavailable" });
  });

  it("an HS256 TMA session passes through untouched (the existing path)", async () => {
    const key = newIssuerKey("k1");
    const hits = { count: 0 };
    const base = await start({
      config: () => CONFIG,
      users: new FakeUsersStore(),
      fetch: jwksFetch(() => [key.jwk], hits),
      now: () => NOW_MS,
    });
    const principalId = `dfl:${randomUUID()}`;
    const token = issueSessionToken(principalId, NOW_MS, "dfl", undefined, "human").token;
    const res = await fetch(`${base}/agents`, { headers: { Authorization: `Bearer ${token}` } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { principal: { id: string }; token: string };
    expect(body.principal.id).toBe(principalId);
    expect(body.token).toBe(token);
    expect(hits.count).toBe(0);
  });

  it("TMA_TENANT_ISSUER=off -> untouched", async () => {
    const key = newIssuerKey("k1");
    const hits = { count: 0 };
    const offConfig = issuerSessionConfigFromEnv({ TMA_TENANT_ISSUER: "off" });
    expect(offConfig.issuer).toBeNull();
    const base = await start({
      config: () => offConfig,
      users: new FakeUsersStore(),
      fetch: jwksFetch(() => [key.jwk], hits),
      now: () => NOW_MS,
    });
    const token = signIssuerToken(key, claims());
    const res = await fetch(`${base}/echo`, { headers: { Authorization: `Bearer ${token}` } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ auth: `Bearer ${token}` });
    expect(hits.count).toBe(0);
  });
});

describe("issuer session config and helpers", () => {
  it("issuerSessionConfigFromEnv defaults, trims trailing slashes and handles off", () => {
    expect(issuerSessionConfigFromEnv({})).toEqual({
      issuer: ISSUER,
      audience: AUDIENCE,
      jwksUrl: JWKS_URL,
    });
    expect(issuerSessionConfigFromEnv({ TMA_TENANT_ISSUER: "https://issuer.test/t/x//", TMA_ISSUER_AUDIENCE: "https://api.test//" })).toEqual({
      issuer: "https://issuer.test/t/x",
      audience: "https://api.test",
      jwksUrl: "https://issuer.test/t/x/.well-known/jwks.json",
    });
    expect(issuerSessionConfigFromEnv({ TMA_TENANT_ISSUER: "off" })).toEqual({ issuer: null, audience: AUDIENCE, jwksUrl: null });
  });

  it("isIssuerToken only matches ES256 tokens from the issuer", () => {
    const key = newIssuerKey("k1");
    const token = signIssuerToken(key, claims());
    expect(isIssuerToken(token, ISSUER)).toBe(true);
    expect(isIssuerToken(token, "https://other.test")).toBe(false);
    const hs = issueSessionToken(`dfl:${randomUUID()}`, NOW_MS, "dfl").token;
    expect(isIssuerToken(hs, ISSUER)).toBe(false);
    expect(isIssuerToken("garbage", ISSUER)).toBe(false);
  });

  it("verifyIssuerSession accepts an aud array and refuses wrong role/sub/times/jti", async () => {
    const key = newIssuerKey("k1");
    const jwks = createIssuerJwks({ url: JWKS_URL, fetch: jwksFetch(() => [key.jwk]), now: () => NOW_MS });
    const seen = createJtiStore(() => NOW_MS);
    const verify = (token: string, seenStore = seen) => verifyIssuerSession(token, { config: CONFIG, jwks, seen: seenStore, nowMs: NOW_MS });

    const sub = `dfl:${randomUUID()}`;
    const ok = await verify(signIssuerToken(key, claims({ aud: ["other", AUDIENCE], sub })));
    expect(ok).toMatchObject({ ok: true, principalId: sub, actorType: "human", agentId: null, expSeconds: NOW_SEC + 900 });

    for (const bad of [
      claims({ role: "anon" }),
      claims({ sub: "not-a-principal" }),
      claims({ exp: NOW_SEC, iat: NOW_SEC }),
      claims({ iat: NOW_SEC + 61, exp: NOW_SEC + 120 }),
      claims({ exp: NOW_SEC + 100.5 }),
      claims({ aud: ["other"] }),
      claims({ jti: "" }),
    ]) {
      expect((await verify(signIssuerToken(key, bad))).ok).toBe(false);
    }

    const replayToken = signIssuerToken(key, claims());
    expect((await verify(replayToken)).ok).toBe(true);
    expect((await verify(replayToken)).ok).toBe(false);
  });

  it("the jti store forgets a jti after its exp and caps itself", () => {
    let nowMs = NOW_SEC * 1000;
    const store = createJtiStore(() => nowMs);
    expect(store.claim("a", NOW_SEC + 10)).toBe(true);
    expect(store.claim("a", NOW_SEC + 10)).toBe(false);
    nowMs = (NOW_SEC + 10) * 1000;
    expect(store.claim("a", NOW_SEC + 20)).toBe(true);
  });

  it("createIssuerJwks keeps the old set on a failed fetch and ignores non-EC/other keys", async () => {
    const key = newIssuerKey("k1");
    let mode: "ok" | "fail" = "ok";
    const fetchImpl: FetchLike = async () =>
      mode === "ok"
        ? json(200, { keys: [key.jwk, { kty: "RSA", kid: "r1", alg: "RS256" }, { ...key.jwk, kid: "k2", crv: "P-384" }] })
        : json(503, {});
    let clock = NOW_MS;
    const jwks = createIssuerJwks({ url: JWKS_URL, fetch: fetchImpl, now: () => clock });
    expect(await jwks.key("k1")).not.toBeNull();
    expect(await jwks.key("r1")).toBeNull();
    expect(await jwks.key("k2")).toBeNull();

    mode = "fail";
    clock += 6 * 60_000; // TTL expired; the failed refetch keeps k1
    expect(await jwks.key("k1")).not.toBeNull();
  });
});
