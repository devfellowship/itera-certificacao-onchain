/**
 * "Can it decide a score?" of one grader version (DFL-02BBE, plan 20261227-tma-backoffice-improvements). The one place
 * in apps/api that computes it: GET /grader-versions (each list row) and GET /grader-versions/:id call it.
 *
 * It mirrors web2 `decideOf` (apps/web2/src/studio/grader-library.ts) and the bar of web2 calibration.ts (`passesBar`,
 * `splitCheck`). The web2 tones map to: ok → "yes", warn → "no", muted → "unknown".
 *
 *   human                                                   → "unknown" (the reference, not a grader)
 *   judge with no version, or tpr and tnr both null         → "unknown" (not measured)
 *   judge, tpr >= 0.9 and tnr >= 0.9, tp+fn >= 30, tn+fp >= 30 → "yes"
 *   any other judge                                         → "no"
 *   code, proof null or total 0                             → "no" (no proof yet)
 *   code, caught === total                                  → "yes"
 *   any other code                                          → "no"
 */
import type { GraderVersionMetaView } from "./eval-results.js";

/** Bar for a judge: true positive rate and true negative rate on the test split (web2 JUDGE_BAR). */
export const JUDGE_BAR = 0.9;
/** Test split floor: at least this many pass labels and this many fail labels (web2 SPLIT_FLOOR). */
export const SPLIT_FLOOR = 30;

export type CanDecide = "yes" | "no" | "unknown";
export type GraderKind = "code" | "judge" | "human";

export interface CanDecideInput {
  proof: GraderVersionMetaView["proof"];
  calibration: GraderVersionMetaView["calibration"];
  tpr: number | null;
  tnr: number | null;
}

/** `d` is null for a known judge with no version yet. */
export function canDecide(kind: GraderKind, d: CanDecideInput | null): CanDecide {
  if (kind === "human") return "unknown";
  if (kind === "judge") {
    if (!d || (d.tpr === null && d.tnr === null)) return "unknown";
    const c = d.calibration;
    const clean = c ? c.tp + c.fn >= SPLIT_FLOOR && c.tn + c.fp >= SPLIT_FLOOR : false;
    const bar = d.tpr !== null && d.tnr !== null && d.tpr >= JUDGE_BAR && d.tnr >= JUDGE_BAR;
    return bar && clean ? "yes" : "no";
  }
  const p = d?.proof ?? null;
  if (!p || p.total === 0) return "no";
  return p.caught === p.total ? "yes" : "no";
}
