/**
 * The hermetic web3 e2e guard must read no model price from the public internet.
 *
 * Failure mode (main bd4c656, run 48177993371, steps S09 and S18): the API read
 * `https://openrouter.ai/api/v1/models` with a 10 s timeout. The read timed out, the price lookup answered
 * null, the estimate answered 404 and the quote used the flat 0.2 USD fee. 7 of the last 100 runs of the
 * job were red or cancelled for network reasons of this kind.
 *
 * This test blocks every connection that does not go to the loopback interface, then runs the real price
 * lookup, the real stub of the guard (scripts/e2e/hermetic/stubs.mjs, started as a child process) and the
 * real estimate and price code. It proves two things:
 *   1. CONTROL: with the network blocked and no override, the lookup has no price and the quote takes the
 *      flat fallback fee (the failure of the run). The guard of this test really blocks.
 *   2. With the URL that the job puts in the API environment (keys.mjs -> GITHUB_ENV ->
 *      ITERA_OPENROUTER_MODELS_URL), the same blocked network gives every price, and the quote price is the
 *      one S09 and S18 assert: list price, 0.1 USD base fee, no fallback.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ceilCents, priceRun, runCostEstimator } from "../evaluations/estimate.js";
import { DEFAULT_RUN_TOKENS_IN, DEFAULT_RUN_TOKENS_OUT, RUN_MAX_COST_USD } from "../http/runs-router.js";
import type { RunsStore } from "./runs-store.js";
import { OPENROUTER_MODELS_URL, openRouterModelsUrl, openRouterPrices, parsePriceList } from "./model-prices.js";

// The file starts a child process (the stub) and runs keys.mjs (it loads @solana/kit): both can be slow on a busy runner.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const REPO = fileURLToPath(new URL("../../../../", import.meta.url));
const STUBS = join(REPO, "scripts/e2e/hermetic/stubs.mjs");
const KEYS = join(REPO, "scripts/e2e/hermetic/keys.mjs");
const FIXTURE = join(REPO, "scripts/e2e/hermetic/openrouter-models.json");
const PATCH = join(REPO, "benchmarks/tsk_webhook_dup/solution/solution.patch");
const MIGRATION_0007 = join(REPO, "db/migrations/0007_catalog.sql");

const BASE_FEE_USD = 0.1;
const FALLBACK_PRICE_USD = 0.2;
// A fresh database: no finished run of the (task, model), so the estimate falls to the list price.
const noHistory: Pick<RunsStore, "costStats"> = { costStats: async () => ({ runs: 0, avgCostUsd: null, avgTokensIn: null, avgTokensOut: null }) };

// ---------------------------------------------------------------------------------------------------
// The network block. Every outbound socket whose host is not loopback fails at once, before any DNS
// lookup, and is recorded. Node's fetch (undici), http and tls all connect through net.Socket#connect.
const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const realConnect = net.Socket.prototype.connect;
let blocked: string[] = [];

function blockPublicNetwork(): void {
  blocked = [];
  net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
    const first = args[0];
    let host: string;
    if (typeof first === "object" && first !== null) {
      const o = first as { host?: string; path?: string };
      if (o.path) return Reflect.apply(realConnect, this, args); // a unix socket
      host = o.host ?? "localhost";
    } else if (typeof first === "number") {
      host = typeof args[1] === "string" ? args[1] : "localhost";
    } else {
      return Reflect.apply(realConnect, this, args); // an IPC path
    }
    if (LOOPBACK.has(host)) return Reflect.apply(realConnect, this, args);
    blocked.push(host);
    const err = Object.assign(new Error(`network blocked by the test: ${host}`), { code: "ENETUNREACH" });
    process.nextTick(() => this.destroy(err));
    return this;
  } as typeof net.Socket.prototype.connect;
}

function unblockNetwork(): void {
  net.Socket.prototype.connect = realConnect;
}

// ---------------------------------------------------------------------------------------------------
// The stub of the guard, as a child process on a free loopback port.
let stub: ChildProcess | null = null;
let stubPort = 0;
let stubBase = "";

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });
}

async function startStub(): Promise<void> {
  stubPort = await freePort();
  stubBase = `http://127.0.0.1:${stubPort}`;
  stub = spawn(process.execPath, [STUBS, "--port", String(stubPort), "--host", "127.0.0.1", "--patch", PATCH], { stdio: ["ignore", "pipe", "pipe"] });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("the stub did not listen within 15 s")), 15_000);
    let out = "";
    stub!.stdout!.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
      if (out.includes('"event":"listening"')) {
        clearTimeout(timer);
        resolve();
      }
    });
    stub!.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`the stub exited with ${code} before it listened: ${out}`));
    });
  });
}

async function stubCounters(): Promise<Record<string, number>> {
  const res = await fetch(`${stubBase}/health`);
  return ((await res.json()) as { counters: Record<string, number> }).counters;
}

// The URL as the job gets it: keys.mjs writes it to keys.env, the stack action appends keys.env to GITHUB_ENV.
async function jobModelsUrl(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "itera-keys-"));
  try {
    await new Promise<void>((resolve, reject) => {
      const run = spawn(process.execPath, [KEYS, dir], { env: { ...process.env, STUB_PORT: String(stubPort) }, stdio: "ignore" });
      run.once("error", reject);
      run.once("exit", (code) => (code === 0 ? resolve() : reject(new Error(`keys.mjs exited with ${code}`))));
    });
    const line = readFileSync(join(dir, "keys.env"), "utf8").split("\n").find((l) => l.startsWith("ITERA_OPENROUTER_MODELS_URL="));
    if (!line) throw new Error("keys.env has no ITERA_OPENROUTER_MODELS_URL");
    return line.slice("ITERA_OPENROUTER_MODELS_URL=".length);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

beforeAll(async () => {
  await startStub();
});

// The job environment sets ITERA_OPENROUTER_MODELS_URL for later steps. Each test starts without it and gets it back after.
const savedUrl = process.env.ITERA_OPENROUTER_MODELS_URL;
beforeEach(() => {
  delete process.env.ITERA_OPENROUTER_MODELS_URL;
});

afterEach(() => {
  unblockNetwork();
  if (savedUrl === undefined) delete process.env.ITERA_OPENROUTER_MODELS_URL;
  else process.env.ITERA_OPENROUTER_MODELS_URL = savedUrl;
});

afterAll(async () => {
  unblockNetwork();
  if (stub && stub.exitCode === null) {
    const exited = new Promise<void>((resolve) => stub!.once("exit", () => resolve()));
    stub.kill("SIGTERM");
    await exited;
  }
});

// What the fixture prices make of one run: list price x the default token budget, capped. The per-token prices
// are written here on purpose: a change of the fixture needs a change of this test.
const HAIKU = { prompt: 0.000001, completion: 0.000005 };
const QWEN = { prompt: 0.00000022, completion: 0.00000095 };
const costOf = (p: { prompt: number; completion: number }): number =>
  Math.min(p.prompt * DEFAULT_RUN_TOKENS_IN + p.completion * DEFAULT_RUN_TOKENS_OUT, RUN_MAX_COST_USD);

describe("the model price list with the public network blocked", () => {
  it("CONTROL: no override and no network = no price, and the quote takes the flat fallback fee (the failure of run 48177993371)", async () => {
    blockPublicNetwork();
    const lookup = openRouterPrices();
    expect(await lookup("qwen/qwen3-coder")).toBeNull();
    expect(await lookup("anthropic/claude-haiku-4.5")).toBeNull();
    // The block is real: the read went to the public host and was refused there.
    expect(blocked).toContain("openrouter.ai");
    const estimate = await runCostEstimator(noHistory, lookup)("tsk_webhook_dup", "1", "qwen/qwen3-coder");
    expect(estimate).toBeNull();
    expect(priceRun(estimate, BASE_FEE_USD, FALLBACK_PRICE_USD)).toMatchObject({ basis: "fallback", baseFeeUsd: 0.2, modelCostEstimateUsd: null });
  });

  it("with the URL that the job sets, the blocked network still gives every price, and S09 and S18 get a list-price quote", async () => {
    const url = await jobModelsUrl();
    expect(url).toBe(`${stubBase}/api/v1/models`);
    process.env.ITERA_OPENROUTER_MODELS_URL = url;
    expect(openRouterModelsUrl()).toBe(url);
    blockPublicNetwork();
    const lookup = openRouterPrices(); // as apps/api/src/server.ts builds it: no argument, the URL comes from the environment
    const estimator = runCostEstimator(noHistory, lookup);

    // S09: the default model of the catalog.
    const haiku = await estimator("tsk_webhook_dup", "1", "anthropic/claude-haiku-4.5");
    expect(haiku).toMatchObject({ basis: "list_price", sampleSize: 0 });
    expect(haiku!.costUsd).toBeCloseTo(costOf(HAIKU), 9);

    // S18: the model of the seeded agent. With the default token budget: 0.0994 + 0.1 base fee = 0.1994, rounded up to the cent.
    const qwen = await estimator("tsk_webhook_dup", "1", "qwen/qwen3-coder");
    expect(qwen).toMatchObject({ basis: "list_price" });
    expect(qwen!.costUsd).toBeCloseTo(costOf(QWEN), 9);
    const price = priceRun(qwen, BASE_FEE_USD, FALLBACK_PRICE_USD);
    expect(price).toMatchObject({ basis: "list_price", baseFeeUsd: BASE_FEE_USD });
    expect(price.modelCostEstimateUsd).toBeCloseTo(costOf(QWEN), 6);
    expect(price.priceUsd).toBe(ceilCents(costOf(QWEN) + BASE_FEE_USD));

    // Nothing went to a public host, and the stub served the list once (the lookup caches it).
    expect(blocked).toEqual([]);
    expect((await stubCounters()).modelList).toBeGreaterThanOrEqual(1);
  });

  it("an unknown model has no price even on the stub list (the 404 of GET /models/:id/estimate stays)", async () => {
    process.env.ITERA_OPENROUTER_MODELS_URL = `${stubBase}/api/v1/models`;
    blockPublicNetwork();
    expect(await openRouterPrices()("nobody/none")).toBeNull();
    expect(blocked).toEqual([]);
  });

  it("a blank override keeps the public list URL", () => {
    expect(openRouterModelsUrl({})).toBe(OPENROUTER_MODELS_URL);
    expect(openRouterModelsUrl({ ITERA_OPENROUTER_MODELS_URL: "   " })).toBe(OPENROUTER_MODELS_URL);
  });
});

describe("the fixture list", () => {
  it("prices every model of the catalog seed (db/migrations/0007_catalog.sql), so no model the guard can pick has no price", () => {
    const sql = readFileSync(MIGRATION_0007, "utf8");
    const block = sql.slice(sql.indexOf("insert into public.models (id, label, provider, enabled, sort) values"));
    const ids = [...block.slice(0, block.indexOf("on conflict")).matchAll(/^\s*\('([a-z0-9._-]+\/[A-Za-z0-9._:~-]+)'/gm)].map((m) => m[1]!);
    expect(ids.length).toBeGreaterThanOrEqual(5);
    const prices = parsePriceList(JSON.parse(readFileSync(FIXTURE, "utf8")));
    for (const id of ids) expect(prices.has(id), `${id} has no price in openrouter-models.json`).toBe(true);
  });

  it("is served by the stub unchanged", async () => {
    const res = await fetch(`${stubBase}/api/v1/models`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(JSON.parse(readFileSync(FIXTURE, "utf8")));
  });
});
