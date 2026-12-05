// Tests of `tma eval judge upload` (plan 20261112-tma-c6-judge-calibration, task C6-JUDGE-UPLOAD): the calibration.json that
// `tma eval judge calibrate` writes (here by the real calibrateJudge with a fake JudgeFn, so the digest is the real digest of
// the test split file) becomes one tma-local-result/3 body that carries `calibration` and `test_split_sha256` as grader
// version fields. The API is a fake fetch; nothing leaves the test. The Postgres side is apps/api judge-upload.pg.test.ts.
// Mutation proof (each is KILLED here): remove the realigned_at cut, put the digest inside calibration, skip the validator.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateLocalResultV3 } from '@itera/contracts';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { Command, Io } from '../command.js';
import { CliError } from '../env.js';
import { calibrateJudge } from '../eval/calibrate.js';
import { sha256 } from '../eval/case.js';
import { buildJudgeUploadBody, carrierCaseKey, JUDGE_CALIBRATION_USE_CASE, readJudgeCalibration, realignedDate } from '../eval/judge-upload.js';
import { SESSION_FORMAT, writeSession } from '../session.js';
import { makeEvalCommand as makeRaw } from './eval.js';

const API = 'https://tma-api.test';
const AGENT = '0b6f3c2e-1d4a-4c8e-9f00-123456789abc';
const MODEL = 'anthropic/claude-sonnet-5.5';
const JUDGE = 'async-wait-lifecycle';
const VERSION = '0.2.0';
const RUBRIC = '# Rubric\nThe run waits with a watcher and ends its turn.\n';
const REALIGNED = '2026-11-17T05:00:00.000Z';

const made: string[] = [];
const tmp = (name: string) => {
  const dir = mkdtempSync(join(tmpdir(), name));
  made.push(dir);
  return dir;
};
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

function capture(): Io & { outText: () => string; errText: () => string } {
  const out: string[] = [];
  const err: string[] = [];
  return { out: (t) => out.push(t), err: (t) => err.push(t), outText: () => out.join('\n'), errText: () => err.join('\n') };
}

function makeEvalCommand(deps = {}): Command {
  const cmd = makeRaw(deps);
  return {
    ...cmd,
    main: async (argv, io) => {
      try {
        return await cmd.main(argv, io);
      } catch (e) {
        if (!(e instanceof CliError)) throw e;
        io.err(e.message);
        return 1;
      }
    },
  };
}

const lines = (rows: Array<[string, boolean]>) => `${rows.map(([id, label]) => JSON.stringify({ id, label })).join('\n')}\n`;

/**
 * An eval repo with a judge version and its labels; `calibrateJudge` writes the real calibration.json:
 * test = 4 pass labels (3 judged pass, 1 judged fail) + 4 fail labels (3 judged fail, 1 judged pass) -> tp 3, fn 1, tn 3, fp 1;
 * train 2 + dev 2 -> n_labels 12, n_test 8.
 */
async function calibratedRepo(): Promise<{ repo: string; judgesDir: string; testBytes: Buffer; dir: string }> {
  const repo = tmp('tma-judge-upload-');
  const labels = join(repo, 'sets', 'calibration', JUDGE);
  const dir = join(repo, 'judges', JUDGE, VERSION);
  mkdirSync(labels, { recursive: true });
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(labels, 'train.jsonl'), lines([['tr1', true], ['tr2', false]]));
  writeFileSync(join(labels, 'dev.jsonl'), lines([['dv1', true], ['dv2', false]]));
  writeFileSync(join(labels, 'test.jsonl'), lines([['p1', true], ['p2', true], ['p3', true], ['p4', true], ['f1', false], ['f2', false], ['f3', false], ['f4', false]]));
  writeFileSync(join(dir, 'rubric.md'), RUBRIC);
  const judgedPass = new Set(['p1', 'p2', 'p3', 'f4']);
  const r = await calibrateJudge({
    repo, judgeId: JUDGE, version: VERSION, model: MODEL, publicSet: true,
    judgeFn: async (i) => ({ infra_ok: true, pass: judgedPass.has(i.outputHandle), reason: null }),
    now: () => new Date(REALIGNED),
  });
  expect(r.calibration).toMatchObject({ n_labels: 12, n_test: 8, tp: 3, fn: 1, tn: 3, fp: 1, realigned_at: REALIGNED });
  return { repo, judgesDir: join(repo, 'judges'), testBytes: readFileSync(join(labels, 'test.jsonl')), dir };
}

/** The fields of the calibration.json that calibrate wrote, as an object a test can change. */
const readCal = (dir: string) => JSON.parse(readFileSync(join(dir, 'calibration.json'), 'utf-8')) as Record<string, unknown>;
const writeCal = (dir: string, c: Record<string, unknown>) => writeFileSync(join(dir, 'calibration.json'), `${JSON.stringify(c, null, 2)}\n`);

const graderOf = (body: ReturnType<typeof buildJudgeUploadBody>) => body.runs[0]!.graders[0] as unknown as Record<string, any>;

function loggedIn(): NodeJS.ProcessEnv {
  const env = { TMA_CONFIG_DIR: join(tmp('tma-cli-test-'), 'cfg'), TMA_API_URL: API };
  writeSession({ format: SESSION_FORMAT, api_url: API, principal: 'dfl:x', session_id: 's', session_token: 'test-session-token', expires_at: '2099-01-01T00:00:00.000Z' }, env);
  return env;
}
const loggedOut = (): NodeJS.ProcessEnv => ({ TMA_CONFIG_DIR: join(tmp('tma-cli-test-'), 'cfg'), TMA_API_URL: API });

/** A fake API that answers `inserted` for a new body and `unchanged` for one it has seen. */
function fakeApi() {
  const seen = new Set<string>();
  return vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    const body = String(init?.body ?? '');
    const action = seen.has(body) ? 'unchanged' : 'inserted';
    seen.add(body);
    return new Response(JSON.stringify({ evaluation_id: 'e0e0e0e0-1111-4222-8333-444444444444', run_ids: ['r'], action, url: 'https://web2.test/e' }), { status: action === 'inserted' ? 201 : 200 });
  });
}
const conflictApi = () =>
  vi.fn(async () => new Response(JSON.stringify({ error: 'grader_conflict', message: `grader ${JUDGE}@${VERSION}#abc exists with another calibration: a new value needs a new semver` }), { status: 409 }));

const flags = (judgesDir: string, extra: string[] = []) => ['judge', 'upload', '--judge', JUDGE, '--version', VERSION, '--model', MODEL, '--agent', AGENT, '--judges-dir', judgesDir, ...extra];

describe('tma eval judge upload: the body of a real calibrate output', () => {
  it('cuts realigned_at to the date, sends the digest as a grader field and passes the contract validator', async () => {
    const { judgesDir, testBytes } = await calibratedRepo();
    const { calibration, rubric } = await readJudgeCalibration(judgesDir, JUDGE, VERSION);
    expect((calibration as Record<string, unknown>).realigned_at).toBe(REALIGNED);
    const body = buildJudgeUploadBody({ agentId: AGENT, judgeId: JUDGE, version: VERSION, model: MODEL, calibration, rubric });
    const g = graderOf(body);
    expect(body.format).toBe('tma-local-result/3');
    expect(g.calibration.realigned_at).toBe('2026-11-17');
    expect(g.test_split_sha256).toBe(sha256(testBytes));
    expect(g.test_split_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(g.calibration).toEqual({ n_labels: 12, n_test: 8, tp: 3, fn: 1, tn: 3, fp: 1, realigned_at: '2026-11-17' });
    expect(Object.keys(g.calibration)).not.toContain('test_split_sha256');
    expect(g).toMatchObject({ id: JUDGE, semver: VERSION, kind: 'judge', code_sha256: sha256(RUBRIC), decisive: false, pass: false, score: null, weight: 0 });
    expect(validateLocalResultV3(body).ok).toBe(true);
  });

  it('is one ungraded carrier run on a judge/calibration case, with no trajectory, and the same input gives the same body', async () => {
    const { judgesDir } = await calibratedRepo();
    const { calibration, rubric } = await readJudgeCalibration(judgesDir, JUDGE, VERSION);
    const input = { agentId: AGENT, judgeId: JUDGE, version: VERSION, model: MODEL, calibration, rubric };
    const body = buildJudgeUploadBody(input);
    expect(body.runs).toHaveLength(1);
    expect(body.runs[0]).toMatchObject({ infra_ok: false, status: 'invalid', trajectory: null });
    expect(body.case).toMatchObject({ case_key: `judge-calibration-${JUDGE}-0-2-0`, use_case_key: JUDGE_CALIBRATION_USE_CASE, mode: 'trace_review', origin_pin_sha256: null });
    expect(body.variant).toMatchObject({ label: 'judge calibration', change_kind: 'none' });
    expect(body.executor.model_id).toBe(MODEL);
    // A task slug is unique in the whole store, so the carrier task names the agent (a digest of its id).
    expect(body.task).toMatchObject({ local: { slug: `judge-calibration-${sha256(AGENT).slice(0, 12)}`, name: 'Judge calibration' } });
    expect(body.ran_from).toBe('2026-11-17T00:00:00.000Z');
    expect(JSON.stringify(buildJudgeUploadBody(input))).toBe(JSON.stringify(body));
  });

  it('keeps a date as it is, and a case key of a long judge id fits the contract', () => {
    expect(realignedDate('2026-11-17')).toBe('2026-11-17');
    expect(realignedDate('2026-11-17T23:59:59Z')).toBe('2026-11-17');
    const key = carrierCaseKey('a'.repeat(63), '10.20.30');
    expect(key).toMatch(/^[a-z0-9][a-z0-9_-]{2,62}$/);
    expect(carrierCaseKey('a'.repeat(63), '10.20.30')).toBe(key);
    expect(carrierCaseKey('a'.repeat(62), '10.20.30')).not.toBe(key);
  });
});

describe('tma eval judge upload --dry-run', () => {
  it('prints the body and sends nothing, logged in or not', async () => {
    const { judgesDir } = await calibratedRepo();
    for (const env of [loggedOut(), loggedIn()]) {
      const fetchImpl = fakeApi();
      const io = capture();
      expect(await makeEvalCommand({ env, fetchImpl }).main(flags(judgesDir, ['--dry-run']), io)).toBe(0);
      expect(fetchImpl).not.toHaveBeenCalled();
      const printed = JSON.parse(io.outText());
      expect(printed.format).toBe('tma-local-result/3');
      expect(printed.runs[0].graders[0].calibration.realigned_at).toBe('2026-11-17');
      expect(printed.runs[0].graders[0].test_split_sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(validateLocalResultV3(printed).ok).toBe(true);
      expect(io.errText()).toMatch(/nothing is sent/);
      expect(io.errText()).toMatch(/TPR 0\.7500 TNR 0\.7500/);
    }
  });

  it('--repo finds judges/ under the eval repo', async () => {
    const { repo } = await calibratedRepo();
    const io = capture();
    expect(await makeEvalCommand({ env: loggedOut(), fetchImpl: fakeApi() }).main(['judge', 'upload', '--judge', JUDGE, '--version', VERSION, '--model', MODEL, '--agent', AGENT, '--repo', repo, '--dry-run'], io)).toBe(0);
    expect(JSON.parse(io.outText()).case.case_key).toBe(`judge-calibration-${JUDGE}-0-2-0`);
  });
});

describe('tma eval judge upload: fail closed, nothing sent', () => {
  const refuses = async (mutate: (c: Record<string, unknown>) => void, message: RegExp) => {
    const { judgesDir, dir } = await calibratedRepo();
    const c = readCal(dir);
    mutate(c);
    writeCal(dir, c);
    const fetchImpl = fakeApi();
    const io = capture();
    expect(await makeEvalCommand({ env: loggedIn(), fetchImpl }).main(flags(judgesDir), io)).toBe(1);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(io.errText()).toMatch(message);
    expect(io.outText()).toBe('');
  };

  it('counts that do not add up to n_test', () => refuses((c) => { c.tp = 4; }, /n_test is 8; tp \+ fn \+ tn \+ fp is 9/));
  it('an n_test above n_labels', () => refuses((c) => { c.n_labels = 6; }, /more than n_labels 6/));
  it('a digest that is not 64 lowercase hex (upper case)', () => refuses((c) => { c.test_split_sha256 = String(c.test_split_sha256).toUpperCase(); }, /test_split_sha256/));
  it('a digest that is not 64 lowercase hex (too short)', () => refuses((c) => { c.test_split_sha256 = String(c.test_split_sha256).slice(0, 63); }, /test_split_sha256/));
  it('a missing digest (a calibration.json from before the digest)', () => refuses((c) => { delete c.test_split_sha256; }, /no test_split_sha256: run tma eval judge calibrate again/));
  it('a realigned_at that is not a UTC time or a date', () => refuses((c) => { c.realigned_at = '2026-11-17T05:00:00+09:00'; }, /realigned_at must be a UTC ISO time/));
  it('a realigned_at that is not a calendar date', () => refuses((c) => { c.realigned_at = '2026-02-31'; }, /not a calendar date/));
  it('a key that the contract does not take', () => refuses((c) => { c.rubric = 'text'; }, /a key that the contract does not take: rubric/));
  it('a count that is not an integer', () => refuses((c) => { c.tn = 3.5; }, /calibration\/tn/));
  it('a version that is not a semver', async () => {
    const { judgesDir, dir } = await calibratedRepo();
    const fetchImpl = fakeApi();
    const io = capture();
    // The folder and the calibration of version 0.2 exist, but the contract takes <major>.<minor>.<patch> only.
    mkdirSync(join(judgesDir, JUDGE, '0.2'), { recursive: true });
    writeFileSync(join(judgesDir, JUDGE, '0.2', 'rubric.md'), RUBRIC);
    writeFileSync(join(judgesDir, JUDGE, '0.2', 'calibration.json'), readFileSync(join(dir, 'calibration.json')));
    expect(await makeEvalCommand({ env: loggedIn(), fetchImpl }).main(['judge', 'upload', '--judge', JUDGE, '--version', '0.2', '--model', MODEL, '--agent', AGENT, '--judges-dir', judgesDir], io)).toBe(1);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(io.errText()).toMatch(/semver/);
  });

  it('no calibration.json, no rubric.md, an agent id that is not a uuid, a model that is not a catalog id', async () => {
    const { judgesDir, dir } = await calibratedRepo();
    const run = async (argv: string[]) => {
      const fetchImpl = fakeApi();
      const io = capture();
      const rc = await makeEvalCommand({ env: loggedIn(), fetchImpl }).main(argv, io);
      expect(fetchImpl).not.toHaveBeenCalled();
      return { rc, err: io.errText() };
    };
    expect(await run(flags(join(judgesDir, 'nowhere')))).toMatchObject({ rc: 1, err: expect.stringMatching(/no calibration: .*calibration\.json is missing/) });
    rmSync(join(dir, 'rubric.md'));
    expect(await run(flags(judgesDir))).toMatchObject({ rc: 1, err: expect.stringMatching(/no rubric/) });
    writeFileSync(join(dir, 'rubric.md'), RUBRIC);
    expect(await run(flags(judgesDir).map((x) => (x === AGENT ? 'not-a-uuid' : x)))).toMatchObject({ rc: 1, err: expect.stringMatching(/--agent must be the id/) });
    expect(await run(flags(judgesDir).map((x) => (x === MODEL ? 'sonnet' : x)))).toMatchObject({ rc: 1, err: expect.stringMatching(/model_id "sonnet" is not a model-catalog id/) });
    expect(await run(['judge', 'upload', '--judge', JUDGE])).toMatchObject({ rc: 1, err: expect.stringMatching(/usage: tma eval judge upload/) });
  });

  it('not logged in: refuses before the network call', async () => {
    const { judgesDir } = await calibratedRepo();
    const fetchImpl = fakeApi();
    const io = capture();
    expect(await makeEvalCommand({ env: loggedOut(), fetchImpl }).main(flags(judgesDir), io)).toBe(1);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(io.errText()).toMatch(/tma login/);
  });
});

describe('tma eval judge upload: the API', () => {
  it('posts the body once to /self-declared-results (not a dry run); the same upload again answers unchanged', async () => {
    const { judgesDir } = await calibratedRepo();
    const env = loggedIn();
    const fetchImpl = fakeApi();
    const first = capture();
    expect(await makeEvalCommand({ env, fetchImpl }).main(flags(judgesDir), first)).toBe(0);
    expect(first.outText()).toMatch(/inserted/);
    const second = capture();
    expect(await makeEvalCommand({ env, fetchImpl }).main(flags(judgesDir), second)).toBe(0);
    expect(second.outText()).toMatch(/unchanged/);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(String(fetchImpl.mock.calls[0]![0])).toBe(`${API}/self-declared-results`);
    const sent = JSON.parse(String(fetchImpl.mock.calls[0]![1]?.body));
    expect(validateLocalResultV3(sent).ok).toBe(true);
    expect(sent.runs[0].graders[0]).toMatchObject({ test_split_sha256: expect.stringMatching(/^[0-9a-f]{64}$/), calibration: { realigned_at: '2026-11-17' } });
    expect(String(fetchImpl.mock.calls[0]![1]?.body)).toBe(String(fetchImpl.mock.calls[1]![1]?.body));
  });

  it('a version that already holds other values (409 grader_conflict) exits 1 and says a new value needs a new semver', async () => {
    const { judgesDir } = await calibratedRepo();
    const fetchImpl = conflictApi();
    const io = capture();
    expect(await makeEvalCommand({ env: loggedIn(), fetchImpl }).main(flags(judgesDir), io)).toBe(1);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(io.errText()).toMatch(/grader_conflict/);
    expect(io.errText()).toMatch(/a new value needs a new semver/);
    expect(io.errText()).toMatch(new RegExp(`${JUDGE}@${VERSION} already holds other values`));
  });
});
