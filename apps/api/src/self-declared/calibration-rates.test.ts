/** The rates that the upload derives from the 2x2 counts of a judge calibration (plan C6, C6-GV-COLUMNS). */
import { describe, expect, it } from "vitest";
import { calibrationRates } from "./calibration-rates.js";

describe("calibrationRates", () => {
  it("TPR = tp / (tp + fn) and TNR = tn / (tn + fp), to 4 decimals", () => {
    expect(calibrationRates({ tp: 40, fn: 3, tn: 39, fp: 4 })).toEqual({ tpr: 0.9302, tnr: 0.9069 });
    expect(calibrationRates({ tp: 28, fn: 2, tn: 27, fp: 3 })).toEqual({ tpr: 0.9333, tnr: 0.9 });
    expect(calibrationRates({ tp: 30, fn: 0, tn: 30, fp: 0 })).toEqual({ tpr: 1, tnr: 1 });
    expect(calibrationRates({ tp: 0, fn: 30, tn: 0, fp: 30 })).toEqual({ tpr: 0, tnr: 0 });
  });

  it("a rate with no label behind it is null, not 0 and not 1", () => {
    expect(calibrationRates({ tp: 5, fn: 0, tn: 0, fp: 0 })).toEqual({ tpr: 1, tnr: null });
    expect(calibrationRates({ tp: 0, fn: 0, tn: 7, fp: 1 })).toEqual({ tpr: null, tnr: 0.875 });
    expect(calibrationRates({ tp: 0, fn: 0, tn: 0, fp: 0 })).toEqual({ tpr: null, tnr: null });
  });

  it("cuts to 4 decimals, never rounds up: 0.89995 is stored under the 0.90 bar", () => {
    // 17999 / 20000 = 0.89995. A round would store 0.9000 and S11 and the decisive gate would read a pass.
    const r = calibrationRates({ tp: 17999, fn: 2001, tn: 18000, fp: 2000 });
    expect(r.tpr).toBe(0.8999);
    expect(r.tpr!).toBeLessThan(0.9);
    expect(r.tnr).toBe(0.9);
  });
});
