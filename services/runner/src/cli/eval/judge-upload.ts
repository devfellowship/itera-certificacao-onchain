// `tma eval judge upload` (plan 20261112-tma-c6-judge-calibration, task C6-JUDGE-UPLOAD): the calibration record of ONE
// judge version, judges/<id>/<semver>/calibration.json (written by `tma eval judge calibrate`), becomes the grader
// version fields of a tma-local-result/3 body, so the API writes them on grader_versions (calibration, tpr, tnr,
// test_split_sha256) and the studio screen S11 stops saying "not measured".
//
//   grader      {id, semver, code_sha256 = sha256(rubric.md), kind judge, calibration, test_split_sha256}. The digest key of
//               calibration.json goes to the GRADER field `test_split_sha256`; it is never a key of `calibration` (the
//               contract closes that object). realigned_at is cut to YYYY-MM-DD: calibrate writes a full ISO time and
//               the contract takes a date only.
//   carrier     A body needs a run. The carrier is a minimal trace_review run, one per judge version: the case
//               `judge-calibration-<id>-<semver>` (use case judge/calibration), one run of the baseline variant "judge
//               calibration", no trajectory, ungraded (infra_ok false, status invalid, which the API stores as
//               infra_error, so no comparison counts it). The grader row on it carries no verdict (pass false, score
//               null, weight 0, decisive false): a calibration is a fact of the VERSION, not a result of the run. The run
//               has no step, so the S13 review queue (runs with a recorded session) never lists it. Its task is a local task
//               with fixed digests; the task slug names the agent (a slug is unique in the whole store).
//   idempotent  the body depends only on calibration.json, rubric.md and the flags (the run time is realigned_at), so the
//               same upload again answers `unchanged`. Other values for a version that holds some are 409 grader_conflict
//               (a new value needs a new semver).
//   fail closed the body is validated with the API's own validator (counts add up, the digest is 64 lowercase hex, the
//               date is a date) and scanned for a credential before any network call.
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { type AgentVersion, type LocalResultV2Plus } from '@itera/contracts';
import { CliError } from '../env.js';
import type { TaskRef } from '../tasks.js';
import { sha256 } from './case.js';
import { assembleRecordedBody, type GraderEntry } from './trace-review.js';
import { baseAgentFrom, catalogModelId } from './upload.js';
import { canonicalJson } from './variant.js';

/** The use case of a calibration carrier case (an L1 pair, so the contract takes it). */
export const JUDGE_CALIBRATION_USE_CASE = 'judge/calibration';
/** The variant label of the carrier run. */
export const JUDGE_CALIBRATION_LABEL = 'judge calibration';
/** The harness of the carrier base agent: the kit measures a judge, no coding agent runs. */
export const JUDGE_CALIBRATION_HARNESS = 'tma-judge';
/** The prefix of the fixed names behind the digests of the carrier task and case. */
export const JUDGE_CALIBRATION_DIGEST = 'tma-judge-calibration/1';

/** The keys of calibration.json: the contract's calibration object, plus the digest that is a grader field. */
const CALIBRATION_KEYS = ['n_labels', 'n_test', 'tp', 'fn', 'tn', 'fp', 'realigned_at', 'test_split_sha256'] as const;
/** What `tma eval judge calibrate` writes: a full UTC ISO time (Date#toISOString). */
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * The date of a realigned_at value: a full UTC ISO time is cut to YYYY-MM-DD (the contract takes a date only), a date stays.
 * Any other spelling is refused: a time with an offset has no single date, and a guess would change the record.
 */
export function realignedDate(value: unknown): string {
  if (typeof value !== 'string' || (!DATE.test(value) && !ISO_UTC.test(value))) {
    throw new CliError('calibration.json: realigned_at must be a UTC ISO time (2026-11-17T05:00:00.000Z) or a date (2026-11-17)');
  }
  const day = value.slice(0, 10);
  if (Number.isNaN(Date.parse(`${day}T00:00:00Z`)) || new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) !== day) {
    throw new CliError(`calibration.json: realigned_at ${value.slice(0, 40)} is not a calendar date`);
  }
  return day;
}

export interface JudgeUploadInput {
  /** The agent that owns the upload (--agent). */
  agentId: string;
  judgeId: string;
  version: string;
  /** The judge model that measured the calibration (catalog id, any spelling): the model of the carrier agent. */
  model: string;
  /** The parsed calibration.json. */
  calibration: unknown;
  /** The text of judges/<id>/<version>/rubric.md: its sha256 is the code digest of the judge version. */
  rubric: string;
}

/** The case key of the carrier of a judge version (3 to 63 characters; a long judge id falls back to a digest). */
export function carrierCaseKey(judgeId: string, version: string): string {
  const readable = `judge-calibration-${judgeId}-${version.replace(/\./g, '-')}`;
  return /^[a-z0-9][a-z0-9_-]{2,62}$/.test(readable) ? readable : `judge-calibration-${sha256(`${judgeId}@${version}`).slice(0, 16)}`;
}

/**
 * The task of the carriers of one agent: one local task with digests of fixed names (no content is read). A task slug is
 * unique in the whole store, so it names the agent (a digest of its id): two users never take the same slug.
 */
function carrierTask(agentId: string): { task: TaskRef; itemSha256: string } {
  const d = (part: string) => sha256(`${JUDGE_CALIBRATION_DIGEST}\n${part}`);
  const contract = d('contract');
  const environment = d('environment\nnone');
  const hidden = d('hidden-tests\nnone');
  return {
    task: { local: { slug: `judge-calibration-${sha256(agentId).slice(0, 12)}`, name: 'Judge calibration', contract_sha256: contract, environment_sha256: environment, hidden_tests_sha256: hidden } } as TaskRef,
    itemSha256: sha256(`tma-judge-calibration-item/1\n${contract}\n${environment}\n${hidden}`),
  };
}

/**
 * Build and validate the tma-local-result/3 body that carries the calibration of one judge version.
 * Refuses (CliError) a record that the contract validator refuses: counts that do not add up, a digest that is not 64
 * lowercase hex, a date that is not a date, a judge id or a version that is not a grader id and a semver.
 */
export function buildJudgeUploadBody(input: JudgeUploadInput): LocalResultV2Plus {
  const c = input.calibration;
  if (!isObject(c)) throw new CliError('calibration.json is not a JSON object');
  const unknown = Object.keys(c).filter((k) => !(CALIBRATION_KEYS as readonly string[]).includes(k));
  if (unknown.length > 0) throw new CliError(`calibration.json has a key that the contract does not take: ${unknown.slice(0, 3).join(', ')}`);
  if (c.test_split_sha256 === undefined || c.test_split_sha256 === null) {
    throw new CliError('calibration.json has no test_split_sha256: run tma eval judge calibrate again (it writes the digest of the test split file)');
  }
  const day = realignedDate(c.realigned_at);
  const calibration = { n_labels: c.n_labels, n_test: c.n_test, tp: c.tp, fn: c.fn, tn: c.tn, fp: c.fp, realigned_at: day };
  const grader = {
    id: input.judgeId,
    semver: input.version,
    code_sha256: sha256(input.rubric),
    kind: 'judge',
    // No verdict: a calibration is a property of the judge version, not the result of the carrier run.
    pass: false,
    score: null,
    weight: 0,
    hard_gate: false,
    decisive: false,
    calibration,
    test_split_sha256: c.test_split_sha256,
  } as unknown as GraderEntry;

  const base: AgentVersion = baseAgentFrom(
    { harness: JUDGE_CALIBRATION_HARNESS, harness_version: null, harness_repo_sha: null, model_id: catalogModelId(input.model), rules_sha256: sha256(input.rubric), skills_sha256: null, mcp_manifest_sha256: null, tools_sha256: null },
    'the judge model',
  );
  const caseKey = carrierCaseKey(input.judgeId, input.version);
  const ranMs = Date.parse(`${day}T00:00:00Z`);
  const { task, itemSha256 } = carrierTask(input.agentId);
  return assembleRecordedBody({
    agentId: input.agentId,
    task,
    itemSha256,
    base,
    session: { harnessVersion: null, model: null, firstMs: ranMs, lastMs: ranMs },
    trajectory: null,
    // Not graded: the carrier run never counts in a comparison (infra_ok false, so the API stores it as infra_error).
    status: 'invalid',
    score: 0,
    manifest: null,
    infraOk: false,
    graders: [grader],
    fallbackMs: ranMs,
    sandboxImageId: null,
    caseRef: {
      case_key: caseKey,
      manifest_sha256: sha256(canonicalJson({ schema: JUDGE_CALIBRATION_DIGEST, case_key: caseKey, judge: input.judgeId, version: input.version })),
      origin_pin_sha256: null,
      mode: 'trace_review',
      use_case_key: JUDGE_CALIBRATION_USE_CASE,
    },
    summary: null,
    variantLabel: JUDGE_CALIBRATION_LABEL,
  });
}

/** Read judges/<id>/<version>/{calibration.json, rubric.md} of the eval repo. */
export async function readJudgeCalibration(judgesDir: string, judgeId: string, version: string): Promise<{ calibration: unknown; rubric: string; file: string }> {
  if (!/^[A-Za-z0-9_.-]{1,80}$/.test(judgeId) || judgeId.startsWith('.')) throw new CliError(`bad judge id: ${judgeId.slice(0, 80)}`);
  if (!/^[A-Za-z0-9_.+-]{1,40}$/.test(version) || version.startsWith('.')) throw new CliError(`bad judge version: ${version.slice(0, 40)}`);
  const dir = join(resolve(judgesDir), judgeId, version);
  const file = join(dir, 'calibration.json');
  const raw = await readFile(file, 'utf-8').catch(() => null);
  if (raw === null) throw new CliError(`no calibration: ${file} is missing (run tma eval judge calibrate first)`);
  let calibration: unknown;
  try {
    calibration = JSON.parse(raw);
  } catch {
    throw new CliError(`${file} is not JSON`);
  }
  const rubric = await readFile(join(dir, 'rubric.md'), 'utf-8').catch(() => null);
  if (rubric === null) throw new CliError(`no rubric: ${join(dir, 'rubric.md')} (its sha256 is the code digest of the judge version)`);
  return { calibration, rubric, file };
}
