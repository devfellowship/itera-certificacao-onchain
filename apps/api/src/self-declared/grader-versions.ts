/**
 * Read side of the grader library (plan 20261112-tma-c5-studio-area-web2, task C5-T5; studio screens S10 and S10a;
 * needs db/migrations/0023_eval_results.sql, and 0024 for the proof and calibration fields). Read only.
 *
 *   GET /grader-versions[?include=known-judges]
 *                              the grader versions of the result-plane tenant, newest first, each with `usedByCount`
 *                              (the grader_results rows that point at it), `proof`, `tpr`, `tnr`, `calibration` (the
 *                              detail shapes; null before 0024) and `canDecide` ("yes" | "no" | "unknown", grader-can-decide.ts;
 *                              DFL-02BBE). With `include=known-judges`, one more row per id of LABEL_JUDGE_IDS that has no
 *                              version in the tenant: id "judge:<judgeId>", semver, codeSha256 and createdAt null,
 *                              usedByCount 0, canDecide "unknown". Without the parameter no such row is added.
 *   GET /grader-versions/:id   one version: judge fields, calibration, proof, `canDecide`, and the latest runs that it
 *                              graded (ids only; the web page links to them).
 *   GET /grader-versions/:id/source[?path=]
 *                              the grader source, planted-bug list and judge prompt from Git at the stored digest
 *                              (C5-SRC-SERVE, grader-source.ts). Mounted only with a resolver; every other method: 405.
 *
 * Tenancy: a grader version belongs to a tenant, not to a principal (the upload path writes the tenant of
 * TMA_RESULT_TENANT, see resultTenantFromEnv). A principal reads the versions of that tenant; a version of another
 * tenant answers the same 404 as an unknown id. Before 0023 both routes answer 503 schema_not_ready.
 */
import { Router, type NextFunction, type Request, type Response } from "express";
import type { Pool } from "pg";
import { requirePrincipal } from "../auth/middleware.js";
import { hasEvalMetaSchema, hasEvalResultsSchema } from "../domain/schema-features.js";
import type { GraderVersionMetaView } from "./eval-results.js";
import { EVAL_RESULTS_MIGRATION, resultTenantFromEnv } from "./store.js";
import { canDecide, type CanDecide } from "./grader-can-decide.js";
import { LABEL_JUDGE_IDS } from "./human-labels.js";
import { FileNotInDigestError, SourceUnavailableError, type GraderSourceResolver } from "./grader-source.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** One stored version as the reader gives it (list row; the router adds `canDecide`). */
export interface GraderVersionRow extends Pick<GraderVersionMetaView, "proof" | "calibration"> {
  id: string;
  graderId: string;
  semver: string;
  kind: "code" | "judge" | "human";
  codeSha256: string;
  judgeModelId: string | null;
  createdAt: string;
  usedByCount: number;
  /** Judge only: true positive rate and true negative rate on the test split. */
  tpr: number | null;
  tnr: number | null;
}

/** One row of the GET /grader-versions answer for a stored version. */
export interface GraderVersionListItem extends GraderVersionRow {
  canDecide: CanDecide;
}

/** The row that `?include=known-judges` appends for a known judge (LABEL_JUDGE_IDS) with no version in the tenant. */
export interface KnownJudgeListItem extends Omit<GraderVersionListItem, "id" | "semver" | "kind" | "codeSha256" | "createdAt"> {
  /** "judge:<judgeId>": not a uuid, so GET /grader-versions/:id answers 404 for it. */
  id: `judge:${string}`;
  semver: null;
  kind: "judge";
  codeSha256: null;
  createdAt: null;
  judgeModelId: null;
  usedByCount: 0;
  proof: null;
  tpr: null;
  tnr: null;
  calibration: null;
  canDecide: "unknown";
}

export interface GraderVersionRecentRun {
  runId: string;
  caseId: string | null;
  evaluationId: string | null;
  pass: boolean;
  gradedAt: string;
}

export interface GraderVersionDetail extends GraderVersionRow, GraderVersionMetaView {
  rubricSha256: string | null;
  paramsSha256: string | null;
  testSplitSha256: string | null;
  recentRuns: GraderVersionRecentRun[];
}

export interface GraderVersionsReader {
  /** False before 0023: both routes answer 503. */
  ready(): Promise<boolean>;
  list(tenant: string): Promise<GraderVersionRow[]>;
  /** The version, or null (unknown id, or another tenant's). */
  detail(id: string, tenant: string): Promise<GraderVersionDetail | null>;
}

const iso = (v: unknown): string => (v instanceof Date ? v.toISOString() : String(v));
const orNull = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

type Calibration = GraderVersionMetaView["calibration"];

function calibrationOf(v: unknown): Calibration {
  const c = v && typeof v === "object" ? (v as Record<string, unknown>) : null;
  return c
    ? {
        nLabels: Number(c.n_labels), nTest: Number(c.n_test), tp: Number(c.tp), fn: Number(c.fn), tn: Number(c.tn), fp: Number(c.fp),
        realignedAt: typeof c.realigned_at === "string" ? c.realigned_at : null,
      }
    : null;
}

/** The columns of a version row; the meta columns (0024) only when the schema has them. */
const versionColumns = (meta: boolean) =>
  `g.id, g.grader_id, g.semver, g.kind, g.code_sha256, g.judge_model_id, g.created_at, g.rubric_sha256, g.params_sha256,
   g.tpr, g.tnr, g.test_split_sha256${meta ? `, g.proof_caught, g.proof_total, g.calibration, g.note, g.author` : ""},
   (select count(*)::int from public.grader_results gr where gr.grader_version_id = g.id and gr.tenant = g.tenant) as used_by`;

function listItem(r: Record<string, unknown>): GraderVersionRow {
  return {
    id: String(r.id),
    graderId: String(r.grader_id),
    semver: String(r.semver),
    kind: r.kind as GraderVersionListItem["kind"],
    codeSha256: String(r.code_sha256),
    judgeModelId: orNull(r.judge_model_id),
    createdAt: iso(r.created_at),
    usedByCount: Number(r.used_by ?? 0),
    proof: r.proof_total == null ? null : { caught: Number(r.proof_caught), total: Number(r.proof_total) },
    tpr: numOrNull(r.tpr),
    tnr: numOrNull(r.tnr),
    calibration: calibrationOf(r.calibration),
  };
}

/** The list answer: each stored row with `canDecide`, then (on request) the known judges that have no version. */
export function listAnswer(rows: GraderVersionRow[], includeKnownJudges: boolean): Array<GraderVersionListItem | KnownJudgeListItem> {
  const out: Array<GraderVersionListItem | KnownJudgeListItem> = rows.map((r) => ({ ...r, canDecide: canDecide(r.kind, r) }));
  if (!includeKnownJudges) return out;
  const have = new Set(rows.map((r) => r.graderId));
  for (const judgeId of LABEL_JUDGE_IDS) {
    if (have.has(judgeId)) continue;
    const row: KnownJudgeListItem = {
      id: `judge:${judgeId}`, graderId: judgeId, semver: null, kind: "judge", codeSha256: null, judgeModelId: null, createdAt: null,
      usedByCount: 0, proof: null, tpr: null, tnr: null, calibration: null, canDecide: "unknown",
    };
    out.push(row);
  }
  return out;
}

export class PgGraderVersionsReader implements GraderVersionsReader {
  constructor(private readonly pool: () => Pool) {}

  ready(): Promise<boolean> {
    return hasEvalResultsSchema(this.pool());
  }

  async list(tenant: string): Promise<GraderVersionRow[]> {
    const pool = this.pool();
    const meta = await hasEvalMetaSchema(pool);
    const { rows } = await pool.query(
      `select ${versionColumns(meta)}
         from public.grader_versions g
        where g.tenant = $1
        order by g.grader_id, g.created_at desc, g.id`,
      [tenant],
    );
    return rows.map(listItem);
  }

  async detail(id: string, tenant: string): Promise<GraderVersionDetail | null> {
    const pool = this.pool();
    const meta = await hasEvalMetaSchema(pool);
    const g = (
      await pool.query(
        `select ${versionColumns(meta)}
           from public.grader_versions g where g.id = $1 and g.tenant = $2`,
        [id, tenant],
      )
    ).rows[0];
    if (!g) return null;
    const recent = await pool.query(
      `select gr.run_id, r.case_id, r.evaluation_id, gr.pass, gr.graded_at
         from public.grader_results gr join public.runs r on r.id = gr.run_id
        where gr.grader_version_id = $1 and gr.tenant = $2
        order by gr.graded_at desc, gr.id limit 5`,
      [id, tenant],
    );
    return {
      ...listItem(g),
      rubricSha256: orNull(g.rubric_sha256),
      paramsSha256: orNull(g.params_sha256),
      testSplitSha256: orNull(g.test_split_sha256),
      note: orNull(g.note),
      author: orNull(g.author),
      recentRuns: recent.rows.map((x: Record<string, unknown>) => ({
        runId: String(x.run_id), caseId: orNull(x.case_id), evaluationId: orNull(x.evaluation_id), pass: Boolean(x.pass), gradedAt: iso(x.graded_at),
      })),
    };
  }
}

export interface GraderVersionsRouterOptions {
  /** TMA_RESULT_TENANT by default. */
  tenant?: string;
  /** C5-SRC-SERVE: GET /grader-versions/:id/source. Absent: the route is not mounted. */
  source?: GraderSourceResolver;
}

const PATH_RE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;

export function createGraderVersionsRouter(reader: GraderVersionsReader, options: GraderVersionsRouterOptions = {}): Router {
  const router = Router();
  const notReady = (res: Response) =>
    res.status(503).json({ error: "schema_not_ready", message: `database schema is not migrated yet (needs db/migrations/${EVAL_RESULTS_MIGRATION})` });

  router.get("/grader-versions", requirePrincipal, async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!(await reader.ready())) return void notReady(res);
      const includeKnownJudges = req.query.include === "known-judges";
      res.json({ graderVersions: listAnswer(await reader.list(options.tenant ?? resultTenantFromEnv()), includeKnownJudges) });
    } catch (e) {
      next(e);
    }
  });

  router.get("/grader-versions/:id", requirePrincipal, async (req: Request, res: Response, next: NextFunction) => {
    const id = String(req.params.id);
    try {
      if (!(await reader.ready())) return void notReady(res);
      const detail = UUID_RE.test(id) ? await reader.detail(id, options.tenant ?? resultTenantFromEnv()) : null;
      if (!detail) return void res.status(404).json({ error: "grader version not found" });
      res.json({ ...detail, canDecide: canDecide(detail.kind, detail) });
    } catch (e) {
      next(e);
    }
  });

  const source = options.source;
  if (source) {
    router.get("/grader-versions/:id/source", requirePrincipal, async (req: Request, res: Response, next: NextFunction) => {
      const id = String(req.params.id);
      const path = typeof req.query.path === "string" ? req.query.path : undefined;
      if (path !== undefined && (!PATH_RE.test(path) || path.split("/").some((s) => s === "." || s === "..")))
        return void res.status(400).json({ error: "bad_path" });
      try {
        if (!(await reader.ready())) return void notReady(res);
        const detail = UUID_RE.test(id) ? await reader.detail(id, options.tenant ?? resultTenantFromEnv()) : null;
        if (!detail) return void res.status(404).json({ error: "grader version not found" });
        const view = await source.resolve(detail, path);
        if (!view)
          return void res.status(404).json({
            error: "digest_not_in_git",
            message: "no commit of the grader source branch gives the stored digest of this version",
          });
        res.set("cache-control", "private, max-age=300").json(view);
      } catch (e) {
        if (e instanceof FileNotInDigestError) return void res.status(404).json({ error: "file_not_in_digest", message: e.message });
        if (e instanceof SourceUnavailableError) return void res.status(503).json({ error: "source_unavailable" });
        next(e);
      }
    });
    // Read only: no write path on the source.
    router.all("/grader-versions/:id/source", (_req: Request, res: Response) => void res.set("allow", "GET, HEAD").status(405).json({ error: "method_not_allowed" }));
  }

  return router;
}
