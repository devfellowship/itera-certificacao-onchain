/**
 * `tma eval judge upload` on a real Postgres (plan 20261112-tma-c6-judge-calibration, task C6-JUDGE-UPLOAD). Runs when
 * ITERA_PG_TEST_URL points at a THROWAWAY Postgres with db/migrations applied up to 0027 (the web3 e2e guard job sets it).
 * Never point it at a real project.
 *
 * The body is made by the command's own builder (services/runner buildJudgeUploadBody) from a REAL calibrate output:
 * calibrateJudge (a fake JudgeFn, the real labels folder, the real digest of the test split file) writes calibration.json,
 * the builder reads it, and the store imports the body (PgSelfDeclaredStore.importResultV2, the code behind
 * POST /self-declared-results). Proves:
 *   - public.grader_versions holds tpr = tp / (tp + fn) and tnr = tn / (tn + fp) cut to the 4 decimals of numeric(5,4)
 *     (not rounded: 40/43 = 0.93023 is 0.9302 and 39/43 = 0.90698 is 0.9069), and test_split_sha256 = the sha256 of the
 *     test split file; the calibration column holds the counts and the date, and no digest key;
 *   - the same upload again answers `unchanged` and changes nothing;
 *   - other counts for the same version are 409 grader_conflict (a new value needs a new semver), and the stored values stay;
 *   - the carrier run is stored as an ungraded run of a judge/calibration trace_review case, and no review queue lists it.
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resetSchemaFeatures } from "../domain/schema-features.js";
import { calibrateJudge } from "../../../../services/runner/src/cli/eval/calibrate.js";
import { buildJudgeUploadBody, readJudgeCalibration } from "../../../../services/runner/src/cli/eval/judge-upload.js";
import { PgHumanLabelStore } from "./human-labels.js";
import { PgSelfDeclaredStore } from "./store.pg.js";
import { SelfDeclaredError } from "./store.js";

const URL_ = process.env.ITERA_PG_TEST_URL;
const MODEL = "anthropic/claude-sonnet-5.5";
const sha256 = (b: string | Buffer) => createHash("sha256").update(b).digest("hex");
const lines = (rows: Array<[string, boolean]>) => `${rows.map(([id, label]) => JSON.stringify({ id, label })).join("\n")}\n`;

describe.skipIf(!URL_)("tma eval judge upload: grader_versions on Postgres", () => {
  const pool = new Pool({ connectionString: URL_, max: 4 });
  const store = new PgSelfDeclaredStore(pool);
  const queue = new PgHumanLabelStore(() => pool);
  const tag = `ju-${randomUUID().slice(0, 8)}`;
  const TENANT = tag;
  const ALICE = `dfl:${randomUUID()}`;
  const JUDGE = `${tag}-judge`;
  const VERSION = "1.0.0";
  const opts = { dryRun: false, perDay: 50, tenant: TENANT };
  const repo = mkdtempSync(join(tmpdir(), "tma-judge-upload-pg-"));
  const RUBRIC = "# Rubric\nThe run waits with a watcher and ends its turn.\n";
  let vendorId = "";
  let agentA = "";
  let testBytes: Buffer;
  let body: ReturnType<typeof buildJudgeUploadBody>;

  const columns = async (semver: string) =>
    (await pool.query(`select tpr, tnr, test_split_sha256, calibration from public.grader_versions where tenant = $1 and grader_id = $2 and semver = $3`, [TENANT, JUDGE, semver])).rows[0];
  const refused = (p: Promise<unknown>) => p.then(() => null, (e) => (e instanceof SelfDeclaredError ? `${e.status} ${e.code}` : String(e)));

  beforeAll(async () => {
    resetSchemaFeatures();
    // An eval repo: 43 pass labels (the judge answers pass for 40) and 43 fail labels (it answers pass for 4) in the test split.
    const labels = join(repo, "sets", "calibration", JUDGE);
    const dir = join(repo, "judges", JUDGE, VERSION);
    mkdirSync(labels, { recursive: true });
    mkdirSync(dir, { recursive: true });
    const ids = (p: string, n: number) => Array.from({ length: n }, (_, i): [string, boolean] => [`${p}${i + 1}`, p.startsWith("p")]);
    writeFileSync(join(labels, "train.jsonl"), lines(ids("ptr", 10).concat(ids("ftr", 10))));
    writeFileSync(join(labels, "dev.jsonl"), lines(ids("pdv", 5).concat(ids("fdv", 5))));
    writeFileSync(join(labels, "test.jsonl"), lines(ids("pt", 43).concat(ids("ft", 43))));
    writeFileSync(join(dir, "rubric.md"), RUBRIC);
    testBytes = readFileSync(join(labels, "test.jsonl"));
    const judgedPass = new Set([...Array.from({ length: 40 }, (_, i) => `pt${i + 1}`), ...Array.from({ length: 4 }, (_, i) => `ft${i + 1}`)]);
    const r = await calibrateJudge({
      repo, judgeId: JUDGE, version: VERSION, model: MODEL, publicSet: true,
      judgeFn: async (i) => ({ infra_ok: true, pass: judgedPass.has(i.outputHandle), reason: null }),
      now: () => new Date("2026-11-17T05:00:00.000Z"),
    });
    expect(r.calibration).toMatchObject({ n_labels: 116, n_test: 86, tp: 40, fn: 3, tn: 39, fp: 4, realigned_at: "2026-11-17T05:00:00.000Z" });

    vendorId = (await pool.query(`insert into public.vendors (display_name) values ($1) returning id`, [tag])).rows[0].id;
    agentA = (await pool.query(
      `insert into public.agents (vendor_id, name, endpoint_url, owner_wallet, model, connector, visibility, status)
       values ($1, $2, $3, $4, 'zai/glm-5.3', 'endpoint', 'private', 'active') returning id`,
      [vendorId, `${tag} a`, `https://${tag}.example`, ALICE],
    )).rows[0].id;
    await pool.query(`insert into public.agent_versions (agent_id, commit_sha, files) values ($1, $2, '[]'::jsonb)`, [agentA, "c".repeat(40)]);
    // The judge model as a custom model of the caller (no shared catalog row is touched).
    await pool.query(`insert into public.user_models (owner_wallet, id, label, provider_key, route_key) values ($1, $2, 'Sonnet 5.5', 'anthropic', 'openrouter')`, [ALICE, MODEL]);
    const { calibration, rubric } = await readJudgeCalibration(join(repo, "judges"), JUDGE, VERSION);
    body = buildJudgeUploadBody({ agentId: agentA, judgeId: JUDGE, version: VERSION, model: MODEL, calibration, rubric });
  });

  afterAll(async () => {
    const tasks = (await pool.query(`select id from public.tasks where owner_wallet = $1`, [ALICE])).rows.map((r) => r.id as string);
    const packs = tasks.length ? (await pool.query(`select pack_id from public.task_versions where task_id = any($1::uuid[])`, [tasks])).rows.map((r) => r.pack_id as string) : [];
    await pool.query(`delete from public.runs where owner_wallet = $1`, [ALICE]);
    await pool.query(`delete from public.evaluations where owner_wallet = $1`, [ALICE]);
    await pool.query(`delete from public.eval_cases where owner_wallet = $1`, [ALICE]);
    await pool.query(`delete from public.eval_variants where owner_wallet = $1`, [ALICE]);
    await pool.query(`delete from public.grader_versions where tenant = $1`, [TENANT]);
    await pool.query(`delete from public.release_declarations where agent_id = $1`, [agentA]);
    if (tasks.length) await pool.query(`delete from public.task_versions where task_id = any($1::uuid[])`, [tasks]);
    if (tasks.length) await pool.query(`delete from public.tasks where id = any($1::uuid[])`, [tasks]);
    if (packs.length) await pool.query(`delete from public.task_packs where id = any($1::text[])`, [packs]);
    await pool.query(`delete from public.user_models where owner_wallet = $1`, [ALICE]);
    await pool.query(`delete from public.agent_versions where agent_id = $1`, [agentA]);
    await pool.query(`delete from public.agents where id = $1`, [agentA]);
    await pool.query(`delete from public.vendors where id = $1`, [vendorId]);
    await pool.end();
    rmSync(repo, { recursive: true, force: true });
  });

  it("writes tpr, tnr (cut to 4 decimals, not rounded) and the digest of the test split file on grader_versions", async () => {
    expect(await store.importResultV2(ALICE, body, opts)).toMatchObject({ action: "inserted" });
    const row = await columns(VERSION);
    // tp 40, fn 3, tn 39, fp 4: 40/43 = 0.930232 -> 0.9302; 39/43 = 0.906976 -> 0.9069 (rounding would give 0.9070).
    expect(row).toMatchObject({ tpr: "0.9302", tnr: "0.9069", test_split_sha256: sha256(testBytes) });
    expect(row.test_split_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(Number(row.tpr)).toBe(Math.floor((40 / 43) * 1e4) / 1e4);
    expect(Number(row.tnr)).toBe(Math.floor((39 / 43) * 1e4) / 1e4);
    // The calibration column: the counts and the date (cut to YYYY-MM-DD); the digest is its own column, never a key of it.
    expect(row.calibration).toEqual({ n_labels: 116, n_test: 86, tp: 40, fn: 3, tn: 39, fp: 4, realigned_at: "2026-11-17" });
    // The code digest of the judge version is the sha256 of rubric.md.
    const gv = (await pool.query(`select kind, code_sha256 from public.grader_versions where tenant = $1 and grader_id = $2`, [TENANT, JUDGE])).rows;
    expect(gv).toEqual([{ kind: "judge", code_sha256: sha256(RUBRIC) }]);
  });

  it("the same upload again answers unchanged and writes nothing", async () => {
    const before = (await pool.query(`select count(*)::int as n from public.runs where owner_wallet = $1`, [ALICE])).rows[0].n;
    expect(await store.importResultV2(ALICE, body, opts)).toMatchObject({ action: "unchanged" });
    expect((await pool.query(`select count(*)::int as n from public.runs where owner_wallet = $1`, [ALICE])).rows[0].n).toBe(before);
    expect(await columns(VERSION)).toMatchObject({ tpr: "0.9302", tnr: "0.9069", test_split_sha256: sha256(testBytes) });
  });

  it("stores the carrier as one ungraded run of a judge/calibration trace_review case, and no review queue lists it", async () => {
    const run = (await pool.query(
      `select r.infra_ok, r.status, c.mode, c.use_case_key, c.origin_pin_sha256,
              (select count(*)::int from public.run_actions a where a.run_id = r.id) as steps,
              (select count(*)::int from public.grader_results gr where gr.run_id = r.id) as graders
         from public.runs r join public.eval_cases c on c.id = r.case_id where r.owner_wallet = $1`,
      [ALICE],
    )).rows;
    expect(run).toEqual([{ infra_ok: false, status: "infra_error", mode: "trace_review", use_case_key: "judge/calibration", origin_pin_sha256: null, steps: 0, graders: 1 }]);
    // A trace_review run with no step has nothing to review: the S13 queue of any judge skips it.
    expect(await queue.queue(TENANT, JUDGE, `person:${randomUUID()}`, 50)).toEqual([]);
    expect(await queue.queue(TENANT, "async-wait-lifecycle", `person:${randomUUID()}`, 50)).toEqual([]);
  });

  it("other counts for the same version are 409 grader_conflict, the stored values stay, and a new semver is its own row", async () => {
    const other = buildJudgeUploadBody({
      agentId: agentA, judgeId: JUDGE, version: VERSION, model: MODEL, rubric: RUBRIC,
      calibration: { n_labels: 116, n_test: 86, tp: 41, fn: 2, tn: 39, fp: 4, realigned_at: "2026-11-18", test_split_sha256: sha256(testBytes) },
    });
    expect(await refused(store.importResultV2(ALICE, other, opts))).toBe("409 grader_conflict");
    expect(await columns(VERSION)).toMatchObject({ tpr: "0.9302", tnr: "0.9069", test_split_sha256: sha256(testBytes) });
    const next = buildJudgeUploadBody({
      agentId: agentA, judgeId: JUDGE, version: "1.0.1", model: MODEL, rubric: RUBRIC,
      calibration: { n_labels: 116, n_test: 86, tp: 41, fn: 2, tn: 39, fp: 4, realigned_at: "2026-11-18", test_split_sha256: sha256(testBytes) },
    });
    expect(await store.importResultV2(ALICE, next, opts)).toMatchObject({ action: "inserted" });
    expect(await columns("1.0.1")).toMatchObject({ tpr: "0.9534", tnr: "0.9069", test_split_sha256: sha256(testBytes) });
    expect(await columns(VERSION)).toMatchObject({ tpr: "0.9302" });
  });
});
