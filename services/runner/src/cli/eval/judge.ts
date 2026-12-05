// The judge grader kind and its calibration gate (plan C3 T5, ADR-5, Q-T6 = A).
//
// One judge = one failure mode = a binary result. The kit, not policy text, decides whether a judge may
// be decisive: a case entry with `decisive: true` counts only when the judge version record
// `<judgesDir>/<id>/<version>/calibration.json` shows TPR >= 0.90 AND TNR >= 0.90 on its test split, and that
// split holds at least 30 pass labels and 30 fail labels (JUDGE_MIN_LABELS_PER_CLASS: a pilot is never decisive).
// Else the result is a side signal (decisive = false) and `reason` says why.
// The model call sits behind an injectable JudgeFn. The default JudgeFn answers infra_ok = false
// (judge_runner_not_configured). A model runner (off by default, with a call cap) is in judge-runner.ts;
// `tma eval judge calibrate --texts-dir <dir> --runner on` uses it.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Grader, GraderInput, GraderOutcome } from './graders.js';
import { PRIVATE_TEXT_ROUTES, privateTextRouteAllowed, routeLabel } from './private-route.js';
import { catalogModelId } from './upload.js';

export const JUDGE_MIN_RATE = 0.9;
/**
 * The label floor of a decisive judge (plan C6, ADR-1, Verification row 6): its test split holds at least this many
 * pass labels and this many fail labels. Below it the rates mean little (3 + 3 labels at 1.0 / 1.0 is a pilot), so the
 * judge stays a side signal. The same floor is SPLIT_FLOOR of the S11 screen and `calibration_split.py --check-floor 30`.
 */
export const JUDGE_MIN_LABELS_PER_CLASS = 30;

/**
 * The route of the default judge provider (alien01, the owner's node). A JudgeFn that sends text anywhere else must say
 * so with its `route`.
 */
export const DEFAULT_JUDGE_ROUTE = 'local';

/** A11 Q1 = B: the models a judge may use when it reads private case text (catalog ids). */
export const PRIVATE_TEXT_JUDGE_MODELS: readonly string[] = [
  'anthropic/claude-opus-5.5',
  'anthropic/claude-sonnet-5.5',
  'anthropic/claude-haiku-5.5',
  'anthropic/claude-fable-5.2',
];
/** Local models served on the owner's own host: route prefix ollama/ or local/. */
export const PRIVATE_TEXT_LOCAL_ROUTE = /^(?:ollama|local)\/\S+$/;

export function privateTextJudgeModelAllowed(model: string): boolean {
  const id = catalogModelId(model);
  return PRIVATE_TEXT_JUDGE_MODELS.includes(id) || PRIVATE_TEXT_LOCAL_ROUTE.test(id);
}

/** A private-text judge call needs a model on the list AND a route on PRIVATE_TEXT_ROUTES. */
export function privateTextModelAllowed(model: string, route: string): boolean {
  return privateTextJudgeModelAllowed(model) && privateTextRouteAllowed(route);
}

/** Why the route of a private-text judge call is refused. */
export function judgeRouteRefusal(model: string, route: string): string {
  return `judge_route_not_allowed_for_private_text: ${catalogModelId(model).slice(0, 80)} would go through the route ${routeLabel(route)}, which is not an A11 reader. ` +
    `OpenRouter is not one. Allowed routes: ${PRIVATE_TEXT_ROUTES.join(', ')}.`;
}

export interface JudgeInput {
  rubric: string;
  /** The case's expected text. */
  expected: string;
  /** A handle (path or digest) of the output under judgment; the JudgeFn reads it itself. */
  outputHandle: string;
  model: string;
}
export interface JudgeAnswer {
  infra_ok: boolean;
  pass: boolean;
  reason: string | null;
}
export type JudgeFn = (input: JudgeInput) => Promise<JudgeAnswer>;

export const unconfiguredJudgeFn: JudgeFn = async () => ({ infra_ok: false, pass: false, reason: 'judge_runner_not_configured: this kit is not wired to a model runner' });

export interface Calibration {
  n_labels: number;
  n_test: number;
  tp: number;
  fn: number;
  tn: number;
  fp: number;
  realigned_at?: string;
  /** sha256 of the test split file that was measured (a grader-version field of the upload; 64 lowercase hex). */
  test_split_sha256?: string;
}

/**
 * Why a calibration record does not allow a decisive judge, or null when it does. The label floor applies to a TEST
 * record; a dev measurement (the hand iteration of C6 ADR-5) passes `{ checkFloor: false }` and is judged on its rates only.
 */
export function calibrationGate(c: unknown, opts: { checkFloor?: boolean } = {}): string | null {
  if (typeof c !== 'object' || c === null) return 'judge_not_calibrated: calibration.json is not an object';
  const r = c as Record<string, unknown>;
  const counts = ['n_test', 'tp', 'fn', 'tn', 'fp'].map((k) => r[k]);
  if (!counts.every((n) => Number.isInteger(n) && (n as number) >= 0)) return 'judge_not_calibrated: counts must be integers of 0 or more';
  const [nTest, tp, fn, tn, fp] = counts as number[];
  if (nTest <= 0) return 'judge_not_calibrated: n_test is 0';
  if (tp + fn + tn + fp !== nTest) return `judge_not_calibrated: counts are inconsistent (tp+fn+tn+fp = ${tp + fn + tn + fp}, n_test = ${nTest})`;
  if (tp + fn === 0) return 'judge_not_calibrated: no positive label in the test split (TPR undefined)';
  if (tn + fp === 0) return 'judge_not_calibrated: no negative label in the test split (TNR undefined)';
  const tpr = tp / (tp + fn);
  const tnr = tn / (tn + fp);
  const why: string[] = [];
  if (tpr < JUDGE_MIN_RATE) why.push(`TPR ${tpr.toFixed(2)} < ${JUDGE_MIN_RATE.toFixed(2)}`);
  if (tnr < JUDGE_MIN_RATE) why.push(`TNR ${tnr.toFixed(2)} < ${JUDGE_MIN_RATE.toFixed(2)}`);
  // The label floor comes after the rate checks, so a record that fails both reports the rates first.
  if (opts.checkFloor !== false) {
    if (tp + fn < JUDGE_MIN_LABELS_PER_CLASS) why.push(`test pass labels ${tp + fn} < ${JUDGE_MIN_LABELS_PER_CLASS}`);
    if (tn + fp < JUDGE_MIN_LABELS_PER_CLASS) why.push(`test fail labels ${tn + fp} < ${JUDGE_MIN_LABELS_PER_CLASS}`);
  }
  return why.length ? `judge_not_calibrated: ${why.join(', ')}` : null;
}

async function readCalibration(judgesDir: string | undefined, id: string, version: string): Promise<{ gate: string | null }> {
  if (!judgesDir) return { gate: 'judge_not_calibrated: no judges dir given' };
  const file = join(judgesDir, id, version, 'calibration.json');
  const raw = await readFile(file, 'utf-8').catch(() => null);
  if (raw === null) return { gate: `judge_not_calibrated: no calibration.json at judges/${id}/${version}/` };
  try {
    return { gate: calibrationGate(JSON.parse(raw)) };
  } catch {
    return { gate: 'judge_not_calibrated: calibration.json is not valid JSON' };
  }
}

export interface JudgeGraderOptions {
  id: string;
  semver: string;
  /** The rubric text: one failure mode. Its digest is the grader code digest. */
  rubric: string;
  /** The case's expected text. */
  expected: string;
  /** The judge model (any spelling; compared by catalog id). */
  model: string;
  /** The eval repo's judges/ folder (the case folder copy or --judges-dir). */
  judgesDir?: string;
  /** The judge reads private case text (default true: fail closed). */
  readsPrivateText?: boolean;
  /** The route of the JudgeFn; default DEFAULT_JUDGE_ROUTE. */
  route?: string;
  judgeFn?: JudgeFn;
  /** Handle of the output under judgment given to the JudgeFn. */
  outputHandle?: (input: GraderInput) => string;
}

const refused = (reason: string): GraderOutcome => ({ pass: false, score: null, infra_ok: false, reason });

export function makeJudgeGrader(o: JudgeGraderOptions): Grader {
  const judgeFn = o.judgeFn ?? unconfiguredJudgeFn;
  return {
    id: o.id,
    semver: o.semver,
    kind: 'judge',
    needsSandbox: false,
    codeSha256: async () => createHash('sha256').update(o.rubric).digest('hex'),
    async run(input) {
      const judgeModel = catalogModelId(o.model);
      if (input.executorModel && catalogModelId(input.executorModel) === judgeModel) {
        return refused(`judge_model_equals_executor: the judge model ${judgeModel} is the executor model (a judge must differ from the executor)`);
      }
      if (o.readsPrivateText ?? true) {
        if (!privateTextJudgeModelAllowed(o.model)) {
          return refused(`judge_model_not_allowed_for_private_text: ${judgeModel} is not a fleet Claude model or a local ollama/ or local/ model (A11 Q1 = B)`);
        }
        const route = o.route ?? DEFAULT_JUDGE_ROUTE;
        if (!privateTextRouteAllowed(route)) return refused(judgeRouteRefusal(o.model, route));
      }
      const answer = await judgeFn({ rubric: o.rubric, expected: o.expected, outputHandle: o.outputHandle?.(input) ?? input.runId, model: o.model });
      if (!answer.infra_ok) return refused(answer.reason ?? 'judge did not measure');
      const { gate } = await readCalibration(o.judgesDir, o.id, o.semver);
      return { pass: answer.pass, score: answer.pass ? 100 : 0, infra_ok: true, reason: gate ?? answer.reason, calibrated: gate === null };
    },
  };
}
