/** The grader library read routes over a fake reader (plan 20261112-tma-c5-studio-area-web2, C5-T5). */
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { issueSessionToken } from "../auth/session.js";
import { canDecide } from "./grader-can-decide.js";
import { createGraderVersionsRouter, type GraderVersionDetail, type GraderVersionRow, type GraderVersionsReader } from "./grader-versions.js";

process.env.ITERA_SESSION_SECRET = "test-session-secret";

const ALICE = "dfl:00000000-0000-4000-8000-00000000000a";
const GV1 = "1b6f3c2e-1d4a-4c8e-9f00-123456789abc";
const GV_OTHER = "2b6f3c2e-1d4a-4c8e-9f00-123456789abc";
const dfl = (id: string) => issueSessionToken(id, Date.now(), "dfl").token;

const detail: GraderVersionDetail = {
  id: GV1, graderId: "hidden-tests", semver: "2.0.0", kind: "judge", codeSha256: "f".repeat(64), judgeModelId: "openrouter/zai/glm-5.3",
  createdAt: "2026-11-12T12:00:00.000Z", usedByCount: 4, rubricSha256: "a".repeat(64), paramsSha256: null, testSplitSha256: null,
  tpr: 0.9, tnr: 0.8, proof: { caught: 3, total: 3 }, note: "v2", author: "claude-main",
  calibration: { nLabels: 30, nTest: 10, tp: 4, fn: 1, tn: 4, fp: 1, realignedAt: null },
  recentRuns: [{ runId: "3b6f3c2e-1d4a-4c8e-9f00-123456789abc", caseId: null, evaluationId: null, pass: true, gradedAt: "2026-11-12T12:05:00.000Z" }],
};

class FakeReader implements GraderVersionsReader {
  isReady = true;
  override: GraderVersionDetail | null = null;
  tenants: string[] = [];
  extra: GraderVersionRow[] = [];
  async ready() {
    return this.isReady;
  }
  async list(tenant: string) {
    this.tenants.push(tenant);
    const { recentRuns: _r, rubricSha256: _a, paramsSha256: _b, testSplitSha256: _c, note: _g, author: _h, ...item } = detail;
    return tenant === "devfellowship" ? [item, ...this.extra] : [];
  }
  async detail(id: string, tenant: string) {
    return id === GV1 && tenant === "devfellowship" ? (this.override ?? detail) : null;
  }
}

let server: Server;
let base = "";
let reader: FakeReader;
beforeEach(async () => {
  reader = new FakeReader();
  const app = express();
  app.use(createGraderVersionsRouter(reader, { tenant: "devfellowship" }));
  server = app.listen(0);
  await new Promise<void>((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});
const get = async (path: string, token?: string) => {
  const res = await fetch(`${base}${path}`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
  return { status: res.status, json: (await res.json()) as any };
};

describe("GET /grader-versions", () => {
  it("lists the versions of the tenant with usedByCount, proof, tpr, tnr, calibration and canDecide (DFL-02BBE)", async () => {
    const r = await get("/grader-versions", dfl(ALICE));
    expect(r.status).toBe(200);
    expect(r.json.graderVersions).toEqual([
      {
        id: GV1, graderId: "hidden-tests", semver: "2.0.0", kind: "judge", codeSha256: "f".repeat(64), judgeModelId: "openrouter/zai/glm-5.3", createdAt: "2026-11-12T12:00:00.000Z", usedByCount: 4,
        proof: { caught: 3, total: 3 }, tpr: 0.9, tnr: 0.8, calibration: { nLabels: 30, nTest: 10, tp: 4, fn: 1, tn: 4, fp: 1, realignedAt: null }, canDecide: "no",
      },
    ]);
  });
  it("without ?include=known-judges appends no judge row (DFL-02BBE)", async () => {
    const r = await get("/grader-versions", dfl(ALICE));
    expect(r.json.graderVersions.map((g: { id: string }) => g.id)).toEqual([GV1]);
    expect((await get("/grader-versions?include=other", dfl(ALICE))).json.graderVersions).toHaveLength(1);
  });
  it("with ?include=known-judges appends one row per known judge with no version (DFL-02BBE)", async () => {
    const r = await get("/grader-versions?include=known-judges", dfl(ALICE));
    expect(r.status).toBe(200);
    expect(r.json.graderVersions.map((g: { id: string }) => g.id)).toEqual([GV1, "judge:async-wait-lifecycle", "judge:external-block-handling"]);
    expect(r.json.graderVersions[2]).toEqual({
      id: "judge:external-block-handling", graderId: "external-block-handling", semver: null, kind: "judge", codeSha256: null, judgeModelId: null,
      createdAt: null, usedByCount: 0, proof: null, tpr: null, tnr: null, calibration: null, canDecide: "unknown",
    });
  });
  it("with ?include=known-judges does not append a judge that has a version (DFL-02BBE)", async () => {
    const { recentRuns: _r, rubricSha256: _a, paramsSha256: _b, testSplitSha256: _c, note: _g, author: _h, ...item } = detail;
    reader.extra = [{ ...item, id: GV_OTHER, graderId: "async-wait-lifecycle" }];
    const r = await get("/grader-versions?include=known-judges", dfl(ALICE));
    expect(r.json.graderVersions.map((g: { id: string }) => g.id)).toEqual([GV1, GV_OTHER, "judge:external-block-handling"]);
  });
  it("answers 401 without a session, and 503 before 0023", async () => {
    expect((await get("/grader-versions")).status).toBe(401);
    reader.isReady = false;
    expect(await get("/grader-versions", dfl(ALICE))).toMatchObject({ status: 503, json: { error: "schema_not_ready" } });
  });
});

describe("GET /grader-versions/:id", () => {
  it("returns the detail with judge, calibration, proof and recent runs", async () => {
    const r = await get(`/grader-versions/${GV1}`, dfl(ALICE));
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ id: GV1, tpr: 0.9, tnr: 0.8, proof: { caught: 3, total: 3 }, calibration: { nLabels: 30 }, recentRuns: [{ pass: true }] });
  });
  it("answers canDecide from the same function as the list (DFL-02BBE)", async () => {
    expect((await get(`/grader-versions/${GV1}`, dfl(ALICE))).json.canDecide).toBe("no");
    reader.override = { ...detail, tpr: 0.95, tnr: 0.93, calibration: { nLabels: 80, nTest: 60, tp: 30, fn: 0, tn: 30, fp: 0, realignedAt: null } };
    expect((await get(`/grader-versions/${GV1}`, dfl(ALICE))).json.canDecide).toBe("yes");
  });
  it("returns tpr, tnr and testSplitSha256 of a calibrated judge version, not null (C6-GV-COLUMNS)", async () => {
    // What the upload writes for 40 / 3 / 39 / 4 counts and a test split digest (PgSelfDeclaredStore, calibrationRates).
    reader.override = { ...detail, tpr: 0.9302, tnr: 0.9069, testSplitSha256: "9".repeat(64) };
    const r = await get(`/grader-versions/${GV1}`, dfl(ALICE));
    expect(r.status).toBe(200);
    expect(r.json.tpr).toBe(0.9302);
    expect(r.json.tnr).toBe(0.9069);
    expect(r.json.testSplitSha256).toBe("9".repeat(64));
  });
  it("answers 401, 404 for another tenant's id and a non uuid, and 503", async () => {
    expect((await get(`/grader-versions/${GV1}`)).status).toBe(401);
    expect(await get(`/grader-versions/${GV_OTHER}`, dfl(ALICE))).toEqual({ status: 404, json: { error: "grader version not found" } });
    expect((await get("/grader-versions/nope", dfl(ALICE))).status).toBe(404);
    reader.isReady = false;
    expect((await get(`/grader-versions/${GV1}`, dfl(ALICE))).status).toBe(503);
  });
  it("scopes by the router tenant", async () => {
    const app = express();
    app.use(createGraderVersionsRouter(reader, { tenant: "other-tenant" }));
    const s = app.listen(0);
    await new Promise<void>((r) => s.once("listening", r));
    const res = await fetch(`http://127.0.0.1:${(s.address() as AddressInfo).port}/grader-versions/${GV1}`, { headers: { authorization: `Bearer ${dfl(ALICE)}` } });
    expect(res.status).toBe(404);
    await new Promise<void>((r) => s.close(() => r()));
  });
});

describe("canDecide (mirrors web2 decideOf: ok yes, warn no, muted unknown)", () => {
  const split = (tp: number, fn: number, tn: number, fp: number) => ({ nLabels: tp + fn + tn + fp, nTest: tp + fn + tn + fp, tp, fn, tn, fp, realignedAt: null });
  const clean = split(30, 0, 30, 0);
  it("human: unknown (the reference, not a grader)", () => {
    expect(canDecide("human", { proof: { caught: 1, total: 1 }, tpr: 1, tnr: 1, calibration: clean })).toBe("unknown");
  });
  it("judge with no version: unknown", () => {
    expect(canDecide("judge", null)).toBe("unknown");
  });
  it("judge with tpr and tnr both null: unknown (not measured)", () => {
    expect(canDecide("judge", { proof: null, tpr: null, tnr: null, calibration: null })).toBe("unknown");
  });
  it("judge at the 0.9 bar on a clean split (30 pass and 30 fail labels): yes", () => {
    expect(canDecide("judge", { proof: null, tpr: 0.9, tnr: 0.9, calibration: clean })).toBe("yes");
  });
  it("judge below the bar, with one rate null, on a small split, or with no calibration: no", () => {
    expect(canDecide("judge", { proof: null, tpr: 0.89, tnr: 0.95, calibration: clean })).toBe("no");
    expect(canDecide("judge", { proof: null, tpr: 0.95, tnr: null, calibration: clean })).toBe("no");
    expect(canDecide("judge", { proof: null, tpr: 0.95, tnr: 0.95, calibration: split(29, 0, 30, 0) })).toBe("no");
    expect(canDecide("judge", { proof: null, tpr: 0.95, tnr: 0.95, calibration: split(30, 0, 29, 0) })).toBe("no");
    expect(canDecide("judge", { proof: null, tpr: 0.95, tnr: 0.95, calibration: null })).toBe("no");
  });
  it("code with proof null or total 0: no (no proof yet)", () => {
    expect(canDecide("code", { proof: null, tpr: null, tnr: null, calibration: null })).toBe("no");
    expect(canDecide("code", { proof: { caught: 0, total: 0 }, tpr: null, tnr: null, calibration: null })).toBe("no");
  });
  it("code that caught every planted bug: yes", () => {
    expect(canDecide("code", { proof: { caught: 3, total: 3 }, tpr: null, tnr: null, calibration: null })).toBe("yes");
  });
  it("code that missed a planted bug: no", () => {
    expect(canDecide("code", { proof: { caught: 2, total: 3 }, tpr: null, tnr: null, calibration: null })).toBe("no");
  });
});
