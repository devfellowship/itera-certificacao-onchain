/**
 * The two rates of a judge calibration (plan 20261112-tma-c6-judge-calibration, C6-GV-COLUMNS). The upload stores the
 * counts of the 2x2 table in grader_versions.calibration (jsonb) and the rates in the columns tpr and tnr (numeric(5,4)),
 * which the S11 screen and GET /grader-versions/:id read. The API derives the rates from the counts, so a client cannot
 * send a rate that its own counts do not give.
 */

export interface CalibrationCounts {
  tp: number;
  fn: number;
  tn: number;
  fp: number;
}

/** num / den, cut (not rounded) to 4 decimals, or null when den is 0. */
function rate4(num: number, den: number): number | null {
  if (den <= 0) return null;
  // The integer product is exact (counts are at most 1,000,000), so the cut never lands one step low.
  return Math.floor((num * 10000) / den) / 10000;
}

/**
 * TPR = tp / (tp + fn) and TNR = tn / (tn + fp), each cut to the 4 decimals of the column. A cut, not a round: a rate
 * of 0.89996 must never be stored as 0.9000, because S11 and the decisive gate both compare the stored value with the
 * 0.90 bar. A rate with no label behind it (a zero denominator) is null: it is not measured.
 */
export function calibrationRates(c: CalibrationCounts): { tpr: number | null; tnr: number | null } {
  return { tpr: rate4(c.tp, c.tp + c.fn), tnr: rate4(c.tn, c.tn + c.fp) };
}
