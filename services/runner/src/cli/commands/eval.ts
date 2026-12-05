// `tma eval case|run|campaign|grade|diff|trajectory|upload|grader prove|judge calibrate|judge upload` (plan 20261112-tma-c3-eval-repo-kit-docs T3, T4, ADR-4): the eval kit.
// A case manifest (tma-case/1, from the private eval repo) becomes a case folder on the host; a variant
// runs N times in the TMA sandbox; the case graders grade each run by id@version; diff compares a
// variant with the baseline. Everything stays on the host until `tma eval upload` (T4) sends the numbers,
// the digests and the structural trajectory (tma-local-result/2). `tma eval trajectory` reads a harness
// trace into a tma-trajectory/1 record with redacted targets.
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { flag, flagList, has, numberFlag, parseArgs, required, type ParsedArgs } from '../args.js';
import type { Command, Io } from '../command.js';
import { apiUrl, childEnv, CliError, userModelKey } from '../env.js';
import { checkAgentId } from '../result.js';
import { loadSessionFile, requireSession } from '../session.js';
import { postResult } from './upload.js';
import { agentSha, baseAgentFrom, buildEvalUpload, variantFolders } from '../eval/upload.js';
import { buildTraceReviewUpload, claudeCodeSessionFacts, readHumanLabel } from '../eval/trace-review.js';
import { buildReviewBatchBody, parseJudge, parseReviewBatch, readJudgeVersions, type JudgeRef, type JudgeRun, REVIEW_BATCH_FORMAT } from '../eval/review-batch.js';
import { WORKFLOW_LABELS_USAGE, workflowLabelsMain } from '../eval/workflow-labels.js';
import { readClaudeCodeSession, trajectoryFromActions, trajectoryLine } from '../eval/trajectory.js';
import type { LocalResultV2Plus } from '@itera/contracts';
import type { RunAction } from '../../types.js';
import { buildCaseFolder, CASE_RUNS_DIR, loadCaseFolder } from '../eval/case.js';
import { evalDiff } from '../eval/diff.js';
import { campaignState, chargeCampaign, initCampaign, MAX_CAMPAIGN_RUNS, MAX_TOKEN_CAP, parseTokenCapFlag, recordTokens, statusLine } from '../eval/campaign.js';
import { checkModelId } from './run.js';
import { gradeRecorded, regrade, runDirs, runVariant, summaryTable, type EvalDeps } from '../eval/runs.js';
import { readVariant } from '../eval/variant.js';
import { parsePriceTable, priceFor, type PriceTable } from '../eval/prices.js';
import { RUN_COST_USAGE, runCostMain } from '../eval/run-cost.js';
import { dryRunGrade } from '../eval/dry-run.js';
import { proveGrader } from '../eval/prove.js';
import { assertJudgeModelAllowed, calibrateJudge } from '../eval/calibrate.js';
import { buildJudgeUploadBody, readJudgeCalibration } from '../eval/judge-upload.js';
import { JUDGE_LABELS_USAGE, judgeLabelsMain } from '../eval/calibration-labels.js';
import type { JudgeFn } from '../eval/judge.js';
import { ALIEN01_ANSWER_SCHEMA, ALIEN01_MAX_TEXT_CHARS, ALIEN01_RELAY_PROMPT_MAX_BYTES, alien01Complete, judgeProviderRoute, judgeRunnerConfig, localCommandComplete, makeModelJudgeFn, openrouterComplete, type RunInfer } from '../eval/judge-runner.js';
import { JUDGE_TEXTS_USAGE, judgeTextsMain } from '../eval/judge-texts.js';

/** The deps of the eval command: the run deps plus the judge of `tma eval judge calibrate`. */
export interface EvalCommandDeps extends EvalDeps {
  /** The JudgeFn of `tma eval judge calibrate` (a test passes a fake; the default does not measure). */
  judgeFn?: JudgeFn;
  /** The infer command of the alien01 judge route (a test passes a fake; the default runs the command without a shell). */
  runInfer?: RunInfer;
  /** The wait of `tma eval judge labels` after a 429 (a test passes a fake). */
  sleep?: (ms: number) => Promise<void>;
}

const CASE_USAGE = `usage: tma eval case --case <case.json> --dest <dir> [--task-dir <bundle>] [--recorded <patch>] [--clone]
  Builds a case folder on this host from a tma-case/1 manifest (dfl-evals cases/<type>/<subtype>/<key>/case.json):
  case.json (byte copy), case.lock.json (every digest), input/ (what the agent sees), runs/.
  --task-dir  the task bundle of the case (default: benchmarks/<slug> of a tma-task <slug>@<version>)
  --recorded  trace_review: the recorded output (a patch file); linked, not copied
  --clone     replay from the pin: clone pin.repo at pin.base_sha into input/ with your own git`;

const RUN_USAGE = `usage: tma eval run --case <case dir> --variant <variant.json> [--repeat 1-10] [--campaign <campaign.json>] [--public-set]
  Runs the variant N times in the TMA sandbox and grades each run with the case graders.
  --campaign  charge the N runs to a campaign (tma eval campaign) BEFORE the first run: at the run cap, nothing starts.
  --public-set  the case set is public. The set is private by default: an agent variant whose model is not on the A11
              private-text reader list (a fleet Claude model, a local ollama/ or local/ model, a z.ai GLM model,
              codex/gpt-5.6-sol, an opencode-go/ model) is refused before any model call, and nothing is charged or written.
              In the kit sandbox only an opencode-go/ model can read a private case, because every other id goes through OpenRouter.
  Output: <case dir>/${CASE_RUNS_DIR}/<variant sha256[:12]>/ (prediction.md, summary.json, one folder per run).
  A variant file (tma-variant/1):
    {"schema":"tma-variant/1","label":"...","kind":"patch","patch":"solution.patch","change_kind":"none","is_baseline":true,"prediction":null}
    {"schema":"tma-variant/1","label":"...","kind":"agent","agent":{"agent_dir":"./agent","model":"<model id>"},
     "change_kind":"rules","is_baseline":false,"prediction":"what you expect against the baseline"}
  kind patch needs no key ("patch": null = no change). kind agent needs your key, as tma run.`;

const CAMPAIGN_USAGE = `usage: tma eval campaign init --file <campaign.json> --name <name> --max-runs <n> [--paid-before <n>] [--token-cap <provider>=<tokens>]...
       tma eval campaign status --file <campaign.json>
       tma eval campaign charge --file <campaign.json> --runs <n> [--model <model id>] [--provider <label>] [--route <route>] [--public-set]
       tma eval campaign record --file <campaign.json> --provider <label> --tokens-in <n> --tokens-out <n> [--cache-read <n>] [--cache-write <n>] [--model <model id>]
  A run-count cap for a campaign. A subscription plan bills 0 dollars per run, so a money cap cannot stop it.
  init    writes the config (tma-campaign/1): max_runs is the hard cap; --paid-before is the count of paid runs
          that happened before the ledger and that it cannot see. --token-cap sets the most tokens the campaign may
          use with one provider label (for example claude-code=2000000); every token kind counts.
  charge  records n runs in the ledger next to the config, or refuses (exit 1) and writes nothing when used + n
          would pass max_runs. A driver that runs a model outside the kit calls this before each run. With token
          caps, --provider is required for a model run; for a capped provider the charge is refused while a charged
          run has no token record, or when the recorded tokens plus n times the largest recorded run pass the cap.
          The case set is private by default: a --model that is not on the A11 private-text reader list is refused
          before the ledger is read or written (executor_model_not_allowed_for_private_text). --public-set lifts
          that when the set is public.
          --route names the route that carries the model call (local, ollama, anthropic, claude-code, zai, codex or
          opencode-go). A driver that runs a model outside the kit names it. Without --route the route is the one of
          the kit sandbox: opencode-go/ ids go to OpenCode Go, every other id goes through OpenRouter, which may not
          read private text.
  record  writes the tokens of the last charged run of a provider, after the model call (tma-campaign-tokens/1).
  status  prints the runs against the cap, the paid runs against the 200 of the A11 budget and the tokens per
          provider. A paid run is a run of a model that is not local and not a fleet Claude model. The ledger is
          the one source of every count.`;

const GRADE_USAGE = `usage: tma eval grade --case <case dir> [--run <run dir>]... [--variant-dir <dir>] [--dry-run [--trace <file>]]
  Grades again with the case graders and ADDS a grading to each run (the old ones stay).
  No --run and no --variant-dir: a trace_review case grades its recorded output; a replay case re-grades every run.
  --dry-run  prints the verdict as JSON (tma-eval-dry-run/1) and writes nothing: no file in the case folder,
             no network call. --trace <file> grades one output file instead of the recorded output or the runs.`;

const GRADER_PROVE_USAGE = `usage: tma eval grader prove <grader dir> [--out <proof.json>] [--timeout <seconds>] [-- <grader argv>...]
  Proves that a library grader (graders/<id>/<semver>/) catches its planted bugs: runs the grader command once per
  fixture (fixtures/mutation-*/, or the list in fixtures/code-mutations.json) as <argv> <fixture dir>, no shell,
  cwd = the grader folder. The grader prints {"pass": true|false} on its last stdout line; a planted bug must not
  pass. A crash, a timeout or no answer is a miss. Writes proof.json (ids, counts, digests): caught, total.
  The command: the argv after --, else "command" in grader.json, else python3 grade.py. Exit 0 only when caught = total.`;

const JUDGE_CALIBRATE_USAGE = `usage: tma eval judge calibrate --judge <id> --version <semver> --model <model id> [--repo <eval repo>]
                                [--labels-dir <dir>] [--judges-dir <dir>] [--public-set]
                                [--texts-dir <dir> [--runner on] [--max-calls <n>] [--provider alien01|openrouter]
                                 [--alien01-cmd <alien01-node run.sh>] [--allow-openrouter]] [--split dev|test]
                                [--verdicts-out <file>] [--dry-run]
  Measures the judge against the human labels sets/calibration/<id>/{train,dev,test}.jsonl ({"id","label"} lines or
  dfl-evals tma-calibration-label/1 rows; a weak row in test is refused) and writes
  judges/<id>/<semver>/calibration.json {n_labels, n_test, tp, fn, tn, fp, realigned_at, test_split_sha256}.
  The judge answers the test split; the rubric is judges/<id>/<semver>/rubric.md.
  --split dev     answer the dev split instead (hand iteration): prints TPR and TNR, writes NO calibration.json.
  --verdicts-out  one {"run_id","verdict"} line per measured item: the input of dfl-evals calibration_metrics.py
                  (95 % bootstrap interval, self/other family). The case set is private by
  default: a judge model outside the private-text list (A11 Q1 = B) is refused. --public-set lifts that.
  --texts-dir     the folder of the item texts (<dir>/<id>.txt for label id <id>); it asks for the model runner.
  --runner on     the model runner is OFF unless you give this. Then the judge calls the model at temperature 0.
  --provider      the route of the model call. alien01 (the default): the owner's own node, a local model
                  (ollama/gemma4:12b or ollama/gemma4:26b) through "<--alien01-cmd> infer"; no key; a text over
                  ${ALIEN01_MAX_TEXT_CHARS} characters, or a prompt over ${ALIEN01_RELAY_PROMPT_MAX_BYTES} bytes (the relay limit), is not
                  measured: fold the texts first with "tma eval judge texts". openrouter: OFF by config (Tainan, Q 20f73d28,
                  2026-11-17): it needs --provider openrouter AND --allow-openrouter, then your OPENROUTER_API_KEY.
                  On a private set only the local routes (alien01, local) may read the text, so --provider openrouter needs --public-set.
  --dry-run       check the provider, the model and the cap and print the plan. No model call, no label read, no write.
                  Exit 1 when the provider is refused (OpenRouter without --allow-openrouter) or the runner is not on.
  --max-calls     the most model calls of one command (default 50, at most 1000): one call per test item, no retry.
                  Off or over the cap, an item is not measured and no calibration.json is written.`;

const JUDGE_UPLOAD_USAGE = `usage: tma eval judge upload --judge <id> --version <semver> --model <judge model id> --agent <agent id>
                              [--repo <eval repo>] [--judges-dir <dir>] [--dry-run]
  Sends judges/<id>/<semver>/calibration.json (written by tma eval judge calibrate) as the grader version fields of ONE
  tma-local-result/3 body: calibration {n_labels, n_test, tp, fn, tn, fp, realigned_at} and test_split_sha256. The API
  writes them on the judge version and derives tpr and tnr, so the studio calibration screen shows the measurement.
  realigned_at is cut to the date (YYYY-MM-DD). The digest is a grader field, never a key of calibration.
  The body needs a run. The carrier is one minimal trace_review run per judge version: the case
  judge-calibration-<id>-<semver> (use case judge/calibration), no session and no step, never graded (infra_ok false).
  The grader row on it has no verdict. The code digest of the judge is sha256(judges/<id>/<semver>/rubric.md).
  --model    the judge model that measured the calibration (the same as in tma eval judge calibrate): the carrier agent.
  --dry-run  build and validate the body, print it, and send nothing (no network call).
  Refuses, and sends nothing, a record that the contract refuses: counts that do not add up (tp + fn + tn + fp is not
  n_test), a digest that is not 64 lowercase hex, a missing digest, a date that is not a date. The same record again
  answers unchanged. A version that already holds other values is 409 grader_conflict: a new value needs a new semver.`;

const DIFF_USAGE = `usage: tma eval diff <baseline> <variant>
  Two variant folders (<case>/${CASE_RUNS_DIR}/<sha12>), two run folders, or two files.
  Files diff by type: .diff/.patch code, .json tree, .md sections + lines, other text lines.`;

const TRAJECTORY_USAGE = `usage: tma eval trajectory --from claude-code <session.jsonl> [--out <file>] [--root <dir>]...
       tma eval trajectory --from opencode <run dir | run.json> [--out <file>]
  Reads a harness trace into tma-trajectory/1: one step per tool call, with the family, status, error class,
  duration, target kind, a REDACTED target (at most 120 characters) and the sha256 of the arguments and the
  result. No prompt, argument, output or file body is kept. --out <run dir>/trajectory.json attaches it to a run.
  --root  a folder whose prefix is dropped from paths (the session cwd is one by default)`;

const UPLOAD_USAGE = `usage: tma eval upload --case <case dir> --variant-dir <dir> --agent <agent id> [--base-agent <file>] [--prices <file>] [--dry-run]
       tma eval upload --mode trace_review --case <case dir> --session <session.jsonl> --agent <agent id>
                       [--base-agent <file>] [--label-file <label.json>] [--label-only] [--variant-label <text>] [--root <dir>]... [--dry-run]
  Sends the runs of ONE variant as one tma-local-result/2 body (numbers, digests, grader rows, trajectory)
  to POST /self-declared-results. --dry-run prints the body and asks the API with ?dry_run=1 when logged in.
  --base-agent  the base agent version (the 8 fields of variant.agent, or a tma-pin/1). Default: the case pin,
                else the agent folder of an agent variant (trace_review: else the harness and model of the session).
  --prices      a tma-model-prices/1 file (models/prices/<date>.json of the eval repo). A patch variant that names its
                producer then uploads a DERIVED cost per run: tokens x the list price of the producer model (the
                cache split of tokens_in is priced when the variant gives cache_read_tokens and cache_write_tokens).
                A model with no entry, or a run with no token count, keeps cost null. It is list price, not money paid.
  --mode trace_review  a RECORDED Claude Code session of a trace_review case: no agent runs. ONE run (repeat 1) of the
                variant "recorded session" (the baseline: change_kind none, no prediction), with the redacted
                trajectory of the session and the latest tma eval grade of the recorded output, if any.
  --label-file  a human label {grader_id, version, pass, score?, labeler?, reason_code?, code_sha256?}: one grader
                result of kind human (decisive only when the case lists that grader at that version). labeler or
                reason_code makes the body tma-local-result/3.
  --label-only  send the human grader only (add a label to a run already uploaded: the API adds one grader row).`;

const REVIEW_BATCH_USAGE = `usage: tma eval review-batch --batch <rows.jsonl> --agent <agent id> --judge <id>@<semver> [--judge ...]
                             [--root <dir>]... [--with-summary] [--limit <n>] [--dry-run]
  Uploads many RECORDED Claude Code sessions as review runs, for the studio review screen (S13): one trace_review
  case per row and ONE run of the variant "recorded session", with the redacted trajectory. No run is graded:
  graders [], infra_ok false, so no comparison counts it; judges and human labels attach to the run later.
  A row (${REVIEW_BATCH_FORMAT}, one JSON object per line):
    {"schema":"${REVIEW_BATCH_FORMAT}","case_key":"...","use_case":"<type>/<subtype>","task_ref":{"kind":"dfl-task","id":"..."},
     "task_label":"DFL-01810","pin":{"pin_sha256":"...","record":{tma-pin/1}},"session_file":"/abs/session.jsonl",
     "task_summary":{"before":"...","expected":"..."}}
  Idempotent: the same batch again answers unchanged for each row. The session text stays on this host.
  --judge         a judge that reviews the cases (it goes into each case manifest; repeatable)
  --with-summary  also send each row's task_summary (default: it stays on this host)
  --limit         upload the first n rows only
  --dry-run       build every body and ask the API with ?dry_run=1 (when logged in); nothing is stored
  A judge run (Q 5da071b7 = A): --judges-dir <eval repo>/judges --judge-model <model id> --judge-cmd <command>
                  --runner on [--max-calls <n>]. Each --judge answers the folded session text (as tma eval judge texts)
                  through "<command> <prompt file>" on this host (env PATH and HOME only; stdout = the answer). A measured
                  answer is a judge grader row: code = sha256(rubric.md), decisive false, labeler judge-model:<model>.
                  The run stays ungraded (infra_ok false). Off unless --runner on; the cap (default 50) counts calls.`;

const USAGE = [
  'usage: tma eval <case|run|campaign|grade|diff|trajectory|upload|cost|review-batch|workflow-labels|grader prove|judge calibrate|judge upload|judge labels|judge texts> ...   (the eval kit: plan C3)',
  '',
  CASE_USAGE,
  '',
  RUN_USAGE,
  '',
  CAMPAIGN_USAGE,
  '',
  GRADE_USAGE,
  '',
  DIFF_USAGE,
  '',
  TRAJECTORY_USAGE,
  '',
  UPLOAD_USAGE,
  '',
  RUN_COST_USAGE,
  '',
  REVIEW_BATCH_USAGE,
  '',
  WORKFLOW_LABELS_USAGE,
  '',
  GRADER_PROVE_USAGE,
  '',
  JUDGE_CALIBRATE_USAGE,
  '',
  JUDGE_UPLOAD_USAGE,
  '',
  JUDGE_LABELS_USAGE,
  '',
  JUDGE_TEXTS_USAGE,
].join('\n');

/** The copy command of the next step, as the studio shows it (umbrella ADR-30, ADR-31). */
const next = (io: Io, cmd: string) => io.out(`next: ${cmd}`);

async function caseMain(argv: string[], io: Io): Promise<number> {
  const a = parseArgs(argv, { case: {}, dest: {}, 'task-dir': {}, recorded: {}, clone: { boolean: true } });
  const caseFile = required(a, 'case', CASE_USAGE);
  const dest = required(a, 'dest', CASE_USAGE);
  const lock = await buildCaseFolder({ caseFile, dest, taskDir: flag(a, 'task-dir'), recorded: flag(a, 'recorded'), clone: has(a, 'clone') });
  io.out(`case ${lock.case_key} (${lock.use_case}, ${lock.mode}) written to ${resolve(dest)}`);
  io.out(`manifest ${lock.manifest_sha256.slice(0, 12)}  task ${lock.task ? `${lock.task.ref} env ${lock.task.environment_sha256.slice(0, 12)}` : 'none on this host'}  pin ${lock.pin_sha256?.slice(0, 12) ?? 'none'}`);
  if (lock.mode === 'trace_review') {
    next(io, `tma eval grade --case ${dest}`);
    next(io, `tma eval upload --mode trace_review --case ${dest} --session <session.jsonl> --agent <agent id> [--label-file <label.json>]`);
  }
  else next(io, `tma eval run --case ${dest} --variant <variant.json> --repeat 3`);
  return 0;
}

async function runMain(argv: string[], io: Io, deps: EvalDeps): Promise<number> {
  const a = parseArgs(argv, { case: {}, variant: {}, repeat: {}, campaign: {}, 'public-set': { boolean: true } });
  const c = await loadCaseFolder(required(a, 'case', RUN_USAGE));
  const v = await readVariant(required(a, 'variant', RUN_USAGE));
  const repeat = numberFlag(a, 'repeat', { min: 1, max: 10, integer: true }) ?? 1;
  const campaign = flag(a, 'campaign');
  const publicSet = has(a, 'public-set');
  if (campaign) {
    // The cap comes before the sandbox, the key check and the first model call: at the cap nothing starts.
    // The A11 reader-list check of the model is inside the charge, before the ledger is touched.
    const state = chargeCampaign(campaign, { runs: repeat, model: v.file.kind === 'agent' ? v.file.agent!.model : null, now: (deps.now ?? (() => new Date()))(), publicSet });
    io.err(`[tma eval] ${statusLine(state)}`);
  }
  const { variantDir, summary } = await runVariant({ c, v, repeat, deps, log: (l) => io.err(l), publicSet });
  io.out(summaryTable(summary));
  io.out(`runs: ${variantDir} (outputs and evidence stay on this host)`);
  return summary.runs.slice(-repeat).every((r) => r.infra_ok) ? 0 : 1;
}

async function campaignMain(argv: string[], io: Io, deps: EvalDeps): Promise<number> {
  const [sub, ...rest] = argv;
  if (sub === 'init') {
    const a = parseArgs(rest, { file: {}, name: {}, 'max-runs': {}, 'paid-before': {}, 'token-cap': { repeat: true } });
    const maxRuns = numberFlag(a, 'max-runs', { min: 1, max: MAX_CAMPAIGN_RUNS, integer: true });
    if (maxRuns === undefined) throw new CliError(`--max-runs is required\n${CAMPAIGN_USAGE}`);
    const file = required(a, 'file', CAMPAIGN_USAGE);
    const tokenCaps: Record<string, number> = {};
    for (const t of flagList(a, 'token-cap')) {
      const [p, n] = parseTokenCapFlag(t);
      if (p in tokenCaps) throw new CliError(`--token-cap ${p} is given twice`);
      tokenCaps[p] = n;
    }
    const c = initCampaign(file, { name: required(a, 'name', CAMPAIGN_USAGE), maxRuns, paidRunsBefore: numberFlag(a, 'paid-before', { min: 0, max: 200, integer: true }), tokenCaps });
    const caps = Object.entries(c.token_caps ?? {}).map(([p, n]) => `${p} ${n} tokens`);
    io.out(`campaign ${c.name} written to ${resolve(file)}: cap ${c.max_runs} run(s), ${c.paid_runs_before} paid run(s) before the ledger${caps.length ? `; token caps: ${caps.join(', ')}` : ''}`);
    return 0;
  }
  if (sub === 'status') {
    const a = parseArgs(rest, { file: {} });
    io.out(statusLine(campaignState(required(a, 'file', CAMPAIGN_USAGE))));
    return 0;
  }
  if (sub === 'charge') {
    const a = parseArgs(rest, { file: {}, runs: {}, model: {}, provider: {}, route: {}, 'public-set': { boolean: true } });
    const runs = numberFlag(a, 'runs', { min: 1, max: MAX_CAMPAIGN_RUNS, integer: true });
    if (runs === undefined) throw new CliError(`--runs is required\n${CAMPAIGN_USAGE}`);
    const model = flag(a, 'model');
    if (model !== undefined) checkModelId(model);
    const provider = flag(a, 'provider');
    const route = flag(a, 'route');
    const state = chargeCampaign(required(a, 'file', CAMPAIGN_USAGE), { runs, model: model ?? null, provider, route, now: (deps.now ?? (() => new Date()))(), publicSet: has(a, 'public-set') });
    io.out(`charged ${runs} run(s)${model ? ` of ${model}` : ''}${provider ? ` to ${provider}` : ''}`);
    io.out(statusLine(state));
    return 0;
  }
  if (sub === 'record') {
    const a = parseArgs(rest, { file: {}, provider: {}, model: {}, 'tokens-in': {}, 'tokens-out': {}, 'cache-read': {}, 'cache-write': {} });
    const n = (k: string, req: boolean): number | undefined => {
      const v = numberFlag(a, k, { min: 0, max: MAX_TOKEN_CAP, integer: true });
      if (req && v === undefined) throw new CliError(`--${k} is required\n${CAMPAIGN_USAGE}`);
      return v;
    };
    const model = flag(a, 'model');
    if (model !== undefined) checkModelId(model);
    const state = recordTokens(required(a, 'file', CAMPAIGN_USAGE), {
      provider: required(a, 'provider', CAMPAIGN_USAGE),
      model: model ?? null,
      tokensIn: n('tokens-in', true)!,
      tokensOut: n('tokens-out', true)!,
      cacheRead: n('cache-read', false),
      cacheWrite: n('cache-write', false),
      now: (deps.now ?? (() => new Date()))(),
    });
    io.out(statusLine(state));
    return 0;
  }
  throw new CliError(`${sub ? `unknown eval campaign command: ${sub}` : 'give an eval campaign command'}\n${CAMPAIGN_USAGE}`);
}

async function gradeMain(argv: string[], io: Io, deps: EvalDeps): Promise<number> {
  const a = parseArgs(argv, { case: {}, run: { repeat: true }, 'variant-dir': {}, 'dry-run': { boolean: true }, trace: {} });
  const c = await loadCaseFolder(required(a, 'case', GRADE_USAGE));
  const log = (l: string) => io.err(l);
  let runs = flagList(a, 'run').map((r) => resolve(r));
  const variantDir = flag(a, 'variant-dir');
  if (variantDir) runs.push(...(await runDirs(resolve(variantDir))));
  const trace = flag(a, 'trace');
  if (trace && !has(a, 'dry-run')) throw new CliError(`--trace needs --dry-run\n${GRADE_USAGE}`);
  if (has(a, 'dry-run')) {
    if (trace && runs.length > 0) throw new CliError(`give --trace or --run/--variant-dir, not both\n${GRADE_USAGE}`);
    io.err('[tma eval] dry run: nothing is written and nothing is sent');
    const verdict = await dryRunGrade({ c, runs, trace, deps, log });
    io.out(JSON.stringify(verdict, null, 2));
    return verdict.outputs.every((o) => o.case.infra_ok) ? 0 : 1;
  }
  if (runs.length === 0 && c.manifest.mode === 'trace_review') {
    const { summary } = await gradeRecorded({ c, deps, log });
    io.out(summaryTable(summary));
    return summary.runs.at(-1)?.infra_ok ? 0 : 1;
  }
  if (runs.length === 0) {
    for (const e of await readdir(resolve(c.dir, CASE_RUNS_DIR), { withFileTypes: true })) if (e.isDirectory()) runs.push(...(await runDirs(resolve(c.dir, CASE_RUNS_DIR, e.name))));
  }
  if (runs.length === 0) throw new CliError(`no run to grade in ${c.dir}: run a variant first (tma eval run)`);
  runs = [...new Set(runs)];
  const summaries = await regrade({ c, runs, deps, log });
  for (const s of summaries) io.out(summaryTable(s));
  return summaries.every((s) => s.runs.every((r) => r.infra_ok)) ? 0 : 1;
}

async function trajectoryMain(argv: string[], io: Io): Promise<number> {
  const a = parseArgs(argv, { from: {}, out: {}, root: { repeat: true } });
  const from = required(a, 'from', TRAJECTORY_USAGE);
  if (a.positionals.length !== 1) throw new CliError(TRAJECTORY_USAGE);
  const input = resolve(a.positionals[0]!);
  let trajectory;
  if (from === 'claude-code') {
    const text = await readFile(input, 'utf-8').catch(() => null);
    if (text === null) throw new CliError(`cannot read ${input}`);
    const r = readClaudeCodeSession(text, { redact: { roots: flagList(a, 'root').map((x) => resolve(x)) } });
    trajectory = r.trajectory;
    if (r.skipped > 0) io.err(`[tma eval] ${r.skipped} line(s) were not JSON and were skipped`);
  } else if (from === 'opencode') {
    const file = input.endsWith('.json') ? input : resolve(input, 'run.json');
    const run = JSON.parse((await readFile(file, 'utf-8').catch(() => 'null')) ?? 'null') as { agent?: { actions?: RunAction[] } } | null;
    if (!run?.agent?.actions) throw new CliError(`${file} is not the run.json of an agent run (no agent.actions)`);
    trajectory = trajectoryFromActions(run.agent.actions);
    if (!trajectory) throw new CliError(`${file}: the actions have no structural fields (a run of an older runner)`);
  } else throw new CliError(`--from must be claude-code or opencode\n${TRAJECTORY_USAGE}`);
  const out = flag(a, 'out');
  const text = `${JSON.stringify(trajectory, null, 2)}\n`;
  if (out) {
    await writeFile(resolve(out), text, 'utf-8');
    io.out(`${trajectoryLine(trajectory)}\nwritten to ${resolve(out)}`);
  } else io.out(text.trimEnd());
  return 0;
}

async function readJsonFile(file: string): Promise<unknown> {
  const raw = await readFile(resolve(file), 'utf-8').catch(() => null);
  if (raw === null) throw new CliError(`cannot read ${file}`);
  try {
    return JSON.parse(raw);
  } catch {
    throw new CliError(`${file} is not JSON`);
  }
}

/** The body of a recorded session on a trace_review case (C3-T9). */
async function traceReviewBody(a: ParsedArgs, c: Awaited<ReturnType<typeof loadCaseFolder>>, agentId: string, io: Io): Promise<LocalResultV2Plus> {
  if (flag(a, 'variant-dir')) throw new CliError('--variant-dir is for a replay case; --mode trace_review uploads --session <session.jsonl>');
  const sessionFile = required(a, 'session', UPLOAD_USAGE);
  const text = await readFile(resolve(sessionFile), 'utf-8').catch(() => null);
  if (text === null) throw new CliError(`cannot read ${sessionFile}`);
  const r = readClaudeCodeSession(text, { redact: { roots: flagList(a, 'root').map((x) => resolve(x)) } });
  if (r.skipped > 0) io.err(`[tma eval] ${r.skipped} line(s) of the session were not JSON and were skipped`);
  const baseFile = flag(a, 'base-agent');
  const labelFile = flag(a, 'label-file');
  const { body, notes } = await buildTraceReviewUpload({
    c,
    agentId,
    trajectory: r.trajectory,
    session: claudeCodeSessionFacts(text),
    baseAgent: baseFile ? baseAgentFrom(await readJsonFile(baseFile), baseFile) : undefined,
    label: labelFile ? readHumanLabel(await readJsonFile(labelFile), labelFile) : undefined,
    labelOnly: has(a, 'label-only'),
    variantLabel: flag(a, 'variant-label'),
  });
  for (const n of notes) io.err(`[tma eval] ${n}`);
  io.err(`[tma eval] trajectory: ${trajectoryLine(r.trajectory)}`);
  return body;
}

async function uploadMain(argv: string[], io: Io, deps: EvalDeps): Promise<number> {
  const a = parseArgs(argv, {
    case: {}, 'variant-dir': {}, agent: {}, 'base-agent': {}, prices: {}, 'dry-run': { boolean: true },
    mode: {}, session: {}, 'label-file': {}, 'label-only': { boolean: true }, 'variant-label': {}, root: { repeat: true },
  });
  const c = await loadCaseFolder(required(a, 'case', UPLOAD_USAGE));
  const agentId = checkAgentId(required(a, 'agent', UPLOAD_USAGE));
  const mode = flag(a, 'mode') ?? 'replay';
  if (mode !== 'replay' && mode !== 'trace_review') throw new CliError(`--mode must be replay or trace_review\n${UPLOAD_USAGE}`);
  if (mode !== c.manifest.mode) throw new CliError(`case ${c.manifest.case_key} is a ${c.manifest.mode} case: give --mode ${c.manifest.mode}`);
  let body: LocalResultV2Plus;
  let prices: PriceTable | undefined;
  if (mode === 'trace_review') {
    if (has(a, 'prices')) throw new CliError('--prices is for --mode replay (a producer patch variant)');
    body = await traceReviewBody(a, c, agentId, io);
  } else {
    for (const k of ['session', 'label-file', 'label-only', 'variant-label']) if (has(a, k)) throw new CliError(`--${k} is for --mode trace_review`);
    let dirs = flag(a, 'variant-dir') ? [resolve(flag(a, 'variant-dir')!)] : [];
    if (dirs.length === 0) {
      dirs = await variantFolders(c.dir);
      if (dirs.length !== 1) throw new CliError(`give --variant-dir: the case has ${dirs.length} variant folders\n${UPLOAD_USAGE}`);
    }
    const baseFile = flag(a, 'base-agent');
    const baseAgent = baseFile ? baseAgentFrom(await readJsonFile(baseFile), baseFile) : undefined;
    const pricesFile = flag(a, 'prices');
    prices = pricesFile ? parsePriceTable(await readFile(resolve(pricesFile)).catch(() => { throw new CliError(`cannot read ${pricesFile}`); }), pricesFile) : undefined;
    body = await buildEvalUpload({ c, variantDir: dirs[0]!, agentId, baseAgent, prices });
  }
  const env = deps.env ?? process.env;
  const base = apiUrl(env);
  const nowMs = (deps.now ?? (() => new Date()))().getTime();
  const dryRun = has(a, 'dry-run');
  let token: string | undefined;
  if (dryRun) {
    const s = loadSessionFile(env);
    token = s && s.api_url === base && Date.parse(s.expires_at) > nowMs ? s.session_token : undefined;
  } else token = requireSession(base, nowMs, env).session_token;
  const label = `${body.case.case_key} / ${body.variant.label}`;
  const used = prices && body.executor.cost_source === 'derived' ? priceFor(prices, body.variant.agent.model_id) : null;
  if (used) io.err(`[tma eval] cost derived from the list price of ${used.model_id}, table as of ${prices!.as_of} (sha256 ${prices!.sha256.slice(0, 12)}), source ${used.source_url}: tokens x list price, not money paid`);
  io.err(`[tma eval] ${label}: ${body.format}, ${body.runs.length} run(s), mean score ${body.summary.score}, agent ${agentSha(body).slice(0, 12)}, variant ${body.variant.variant_sha256.slice(0, 12)}`);
  if (dryRun) {
    io.err('dry run: this is exactly what tma eval upload sends:');
    io.out(JSON.stringify(body, null, 2));
    if (!token) {
      io.err('You are not logged in, so the API checks are skipped. Run tma login, then tma eval upload --dry-run again.');
      return 0;
    }
  }
  const r = await postResult({ base, body, label, dryRun, token, fetchImpl: deps.fetchImpl, io });
  return r.ok ? 0 : 1;
}

/** The judge run of review-batch from its flags, or null when no judge flag is given. Off unless --runner on. */
async function reviewJudgeRun(a: ParsedArgs, judges: JudgeRef[], deps: EvalCommandDeps): Promise<{ run: JudgeRun; spent: () => string } | null> {
  const names = ['judges-dir', 'judge-model', 'judge-cmd', 'runner', 'max-calls'];
  if (!names.some((n) => flag(a, n) !== undefined)) return null;
  const judgesDir = flag(a, 'judges-dir');
  const model = flag(a, 'judge-model');
  const cmd = flag(a, 'judge-cmd');
  if (!judgesDir || !model || !cmd) throw new CliError(`a judge run needs --judges-dir, --judge-model and --judge-cmd\n${REVIEW_BATCH_USAGE}`);
  const base = judgeRunnerConfig({ runner: flag(a, 'runner'), maxCalls: flag(a, 'max-calls') });
  // The provider rule of judge calibrate is not this route: only the switch and the cap carry over.
  const config = { ...base, provider: 'local' as const };
  if (!config.enabled) throw new CliError(`the judge run is off: ${config.note ?? 'give --runner on'}`);
  const versions = await readJudgeVersions(resolve(judgesDir), judges);
  const made = makeModelJudgeFn({
    complete: localCommandComplete({ command: cmd, baseEnv: childEnv(deps.env ?? process.env), run: deps.runInfer }),
    config,
    loadText: async (text) => text,
  });
  return { run: { judgeFn: made.judgeFn, model, versions }, spent: () => `judge run: ${made.budget.used} of ${made.budget.cap} model call(s) used` };
}

async function reviewBatchMain(argv: string[], io: Io, deps: EvalCommandDeps): Promise<number> {
  const a = parseArgs(argv, { batch: {}, agent: {}, judge: { repeat: true }, root: { repeat: true }, 'with-summary': { boolean: true }, limit: {}, 'dry-run': { boolean: true }, 'judges-dir': {}, 'judge-model': {}, 'judge-cmd': {}, runner: {}, 'max-calls': {} });
  const file = required(a, 'batch', REVIEW_BATCH_USAGE);
  const agentId = checkAgentId(required(a, 'agent', REVIEW_BATCH_USAGE));
  const judges = flagList(a, 'judge').map(parseJudge);
  if (judges.length === 0) throw new CliError(`give at least one --judge <id>@<semver>\n${REVIEW_BATCH_USAGE}`);
  const text = await readFile(resolve(file), 'utf-8').catch(() => null);
  if (text === null) throw new CliError(`cannot read ${file}`);
  let rows = parseReviewBatch(text, file);
  const limit = numberFlag(a, 'limit', { min: 1, max: rows.length, integer: true });
  if (limit !== undefined) rows = rows.slice(0, limit);
  const roots = flagList(a, 'root').map((x) => resolve(x));
  const withSummary = has(a, 'with-summary');
  const judgeRun = await reviewJudgeRun(a, judges, deps);
  // Build every body before the first network call: one bad row stops the batch with nothing sent.
  const bodies: LocalResultV2Plus[] = [];
  for (const row of rows) {
    const { body, notes } = await buildReviewBatchBody(row, { agentId, judges, redact: { roots }, withSummary, judgeRun: judgeRun?.run });
    for (const n of notes) io.err(`[tma eval] ${n}`);
    bodies.push(body);
  }
  if (judgeRun) {
    const rowsWithJudge = bodies.filter((b) => b.runs[0]!.graders.some((g) => g.kind === 'judge')).length;
    io.out(`${judgeRun.spent()}; ${rowsWithJudge} of ${bodies.length} row(s) carry a judge result`);
  }
  const env = deps.env ?? process.env;
  const base = apiUrl(env);
  const nowMs = (deps.now ?? (() => new Date()))().getTime();
  const dryRun = has(a, 'dry-run');
  let token: string | undefined;
  if (dryRun) {
    const s = loadSessionFile(env);
    token = s && s.api_url === base && Date.parse(s.expires_at) > nowMs ? s.session_token : undefined;
    if (!token) {
      io.err(`dry run: ${bodies.length} bodies are valid. You are not logged in, so the API checks are skipped.`);
      return 0;
    }
  } else token = requireSession(base, nowMs, env).session_token;
  const counts = new Map<string, number>();
  let failed = 0;
  for (const body of bodies) {
    const r = await postResult({ base, body, label: `${body.case.case_key} / ${body.variant.label}`, dryRun, token, fetchImpl: deps.fetchImpl, io });
    if (!r.ok) failed += 1;
    else counts.set(r.action ?? 'unknown', (counts.get(r.action ?? 'unknown') ?? 0) + 1);
  }
  const parts = [...counts.entries()].sort().map(([k, n]) => `${k} ${n}`);
  io.out(`review-batch: ${bodies.length} row(s)${dryRun ? ' (dry run)' : ''}: ${parts.join(', ') || 'none sent'}${failed ? `, refused ${failed}` : ''}`);
  return failed === 0 ? 0 : 1;
}

async function graderMain(argv: string[], io: Io): Promise<number> {
  const [sub, ...rest] = argv;
  if (sub !== 'prove') throw new CliError(`${sub ? `unknown eval grader command: ${sub}` : 'give an eval grader command'}\n${GRADER_PROVE_USAGE}`);
  const a = parseArgs(rest, { out: {}, timeout: {} });
  const [dir, ...cmd] = a.positionals;
  if (!dir) throw new CliError(GRADER_PROVE_USAGE);
  const timeout = numberFlag(a, 'timeout', { min: 1, max: 3600 });
  const { proof, file } = await proveGrader({ graderDir: dir, argv: cmd, out: flag(a, 'out'), timeoutMs: timeout === undefined ? undefined : timeout * 1000, log: (l) => io.err(l) });
  io.out(`grader ${proof.grader.id}@${proof.grader.version} (code ${proof.grader.code_sha256.slice(0, 12)}): caught ${proof.caught} of ${proof.total} planted bugs`);
  io.out(`proof: ${file}`);
  if (proof.reason) io.out(`proof is red: ${proof.reason}`);
  return proof.ok ? 0 : 1;
}

/** `tma eval judge upload`: the calibration record of one judge version becomes the grader version fields of one upload. */
async function judgeUploadMain(rest: string[], io: Io, deps: EvalCommandDeps): Promise<number> {
  const a = parseArgs(rest, { judge: {}, version: {}, model: {}, agent: {}, repo: {}, 'judges-dir': {}, 'dry-run': { boolean: true } });
  const judgeId = required(a, 'judge', JUDGE_UPLOAD_USAGE);
  const version = required(a, 'version', JUDGE_UPLOAD_USAGE);
  const model = required(a, 'model', JUDGE_UPLOAD_USAGE);
  const agentId = checkAgentId(required(a, 'agent', JUDGE_UPLOAD_USAGE));
  const judgesDir = flag(a, 'judges-dir') ?? join(resolve(flag(a, 'repo') ?? process.cwd()), 'judges');
  const { calibration, rubric, file } = await readJudgeCalibration(judgesDir, judgeId, version);
  // Every refusal is before the first network call: the body is built and validated with the API's own validator.
  const body = buildJudgeUploadBody({ agentId, judgeId, version, model, calibration, rubric });
  const g = body.runs[0]!.graders[0] as unknown as { code_sha256: string; calibration: { n_labels: number; n_test: number; tp: number; fn: number; tn: number; fp: number; realigned_at: string | null }; test_split_sha256: string };
  const k = g.calibration;
  const rate = (n: number, d: number) => (d === 0 ? 'n/a' : (Math.floor((n / d) * 10000) / 10000).toFixed(4));
  io.err(`[tma eval] judge ${judgeId}@${version} (code ${g.code_sha256.slice(0, 12)}): n_labels ${k.n_labels}, n_test ${k.n_test}, tp ${k.tp} fn ${k.fn} tn ${k.tn} fp ${k.fp}, TPR ${rate(k.tp, k.tp + k.fn)} TNR ${rate(k.tn, k.tn + k.fp)}, realigned ${k.realigned_at}, test split ${g.test_split_sha256.slice(0, 12)} (from ${file})`);
  io.err(`[tma eval] carrier: case ${body.case.case_key}, ${body.format}, one ungraded run`);
  if (has(a, 'dry-run')) {
    io.err('dry run: this is exactly what tma eval judge upload sends; nothing is sent:');
    io.out(JSON.stringify(body, null, 2));
    return 0;
  }
  const env = deps.env ?? process.env;
  const base = apiUrl(env);
  const token = requireSession(base, (deps.now ?? (() => new Date()))().getTime(), env).session_token;
  const r = await postResult({ base, body, label: `${body.case.case_key} / ${body.variant.label}`, dryRun: false, token, fetchImpl: deps.fetchImpl, io });
  if (!r.ok && r.status === 409) io.err(`judge ${judgeId}@${version} already holds other values on the API: a new value needs a new semver (calibrate and upload a new version).`);
  return r.ok ? 0 : 1;
}

async function judgeMain(argv: string[], io: Io, deps: EvalCommandDeps): Promise<number> {
  const [sub, ...rest] = argv;
  if (sub === 'labels') return judgeLabelsMain(rest, io, deps);
  if (sub === 'texts') return judgeTextsMain(rest, io);
  if (sub === 'upload') return judgeUploadMain(rest, io, deps);
  if (sub !== 'calibrate') throw new CliError(`${sub ? `unknown eval judge command: ${sub}` : 'give an eval judge command'}\n${JUDGE_CALIBRATE_USAGE}\n\n${JUDGE_UPLOAD_USAGE}\n\n${JUDGE_LABELS_USAGE}\n\n${JUDGE_TEXTS_USAGE}`);
  const a = parseArgs(rest, { judge: {}, version: {}, model: {}, repo: {}, 'labels-dir': {}, 'judges-dir': {}, 'public-set': { boolean: true }, 'texts-dir': {}, runner: {}, 'max-calls': {}, split: {}, 'verdicts-out': {}, provider: {}, 'alien01-cmd': {}, 'allow-openrouter': { boolean: true }, 'dry-run': { boolean: true } });
  const model = required(a, 'model', JUDGE_CALIBRATE_USAGE);
  const flagsOf = { runner: flag(a, 'runner'), maxCalls: flag(a, 'max-calls'), provider: flag(a, 'provider'), allowOpenrouter: has(a, 'allow-openrouter'), model };
  const route = judgeProviderRoute(judgeRunnerConfig(flagsOf).provider);
  if (has(a, 'dry-run')) {
    const c = judgeRunnerConfig(flagsOf);
    const cmd = flag(a, 'alien01-cmd');
    io.out(`judge runner plan: provider ${c.provider}, model ${model}, cap ${c.maxCalls} call(s), runner ${c.enabled ? 'on' : 'off'}${c.provider === 'alien01' ? `, infer command ${cmd ? 'given' : 'not given'}` : ''}`);
    if (c.note) io.out(`refused: ${c.note}`);
    if (!has(a, 'public-set')) {
      try {
        assertJudgeModelAllowed(model, route);
      } catch (e) {
        io.out(`refused: ${e instanceof Error ? e.message : String(e)}`);
        return 1;
      }
    }
    io.out('dry run: no model call, no label read, nothing written');
    return c.enabled && (c.provider !== 'alien01' || Boolean(cmd)) ? 0 : 1;
  }
  if (!has(a, 'public-set')) assertJudgeModelAllowed(model, route);
  let judgeFn = deps.judgeFn;
  let spent: (() => string) | null = null;
  const textsDir = flag(a, 'texts-dir');
  if (!textsDir && (flag(a, 'runner') !== undefined || flag(a, 'max-calls') !== undefined)) throw new CliError('--runner and --max-calls need --texts-dir');
  if (!judgeFn && textsDir) {
    const config = judgeRunnerConfig(flagsOf);
    const env = deps.env ?? process.env;
    const alien = config.provider === 'alien01';
    const cmd = flag(a, 'alien01-cmd');
    if (config.enabled && alien && !cmd) throw new CliError('the alien01 route needs --alien01-cmd <path of the alien01-node run.sh>');
    const apiKey = config.enabled && !alien ? userModelKey('openrouter', env) : '';
    const dir = resolve(textsDir);
    const made = makeModelJudgeFn({
      complete: alien
        ? alien01Complete({ command: cmd ?? '', baseEnv: childEnv(env), run: deps.runInfer })
        : openrouterComplete({ apiKey, fetchImpl: deps.fetchImpl }),
      config,
      ...(alien ? { maxTextChars: ALIEN01_MAX_TEXT_CHARS, maxPromptBytes: ALIEN01_RELAY_PROMPT_MAX_BYTES, schema: ALIEN01_ANSWER_SCHEMA } : {}),
      publicText: has(a, 'public-set'),
      loadText: async (handle) => {
        if (!/^[A-Za-z0-9_.-]{1,120}$/.test(handle) || handle.startsWith('.')) throw new Error('bad handle');
        return readFile(resolve(dir, `${handle}.txt`), 'utf-8');
      },
    });
    judgeFn = made.judgeFn;
    spent = () => `judge runner: ${made.budget.used} of ${made.budget.cap} model call(s) used`;
  }
  const r = await calibrateJudge({
    repo: flag(a, 'repo') ?? process.cwd(),
    judgeId: required(a, 'judge', JUDGE_CALIBRATE_USAGE),
    version: required(a, 'version', JUDGE_CALIBRATE_USAGE),
    model,
    publicSet: has(a, 'public-set'),
    route,
    labelsDir: flag(a, 'labels-dir'),
    judgesDir: flag(a, 'judges-dir'),
    judgeFn,
    split: flag(a, 'split') as 'dev' | 'test' | undefined,
    verdictsOut: flag(a, 'verdicts-out'),
    now: deps.now,
  });
  if (spent) io.out(spent());
  const m = r.measured;
  const rate = (x: number | null) => (x === null ? 'n/a' : x.toFixed(4));
  io.out(`judge calibration (${m.split} split): n ${m.n}, tp ${m.tp} fn ${m.fn} tn ${m.tn} fp ${m.fp}, TPR ${rate(m.tpr)} TNR ${rate(m.tnr)}`);
  if (r.verdictsFile) io.out(`verdicts: ${r.verdictsFile}`);
  if (r.calibration === null) {
    io.out(`${m.split} split: no calibration.json is written (the gate reads the test split only)`);
    io.out(r.gate === null ? 'dev: both rates >= 0.90; run the test split once on this version' : `dev: under the bar (${r.gate})`);
    return 0;
  }
  const k = r.calibration;
  io.out(`judge calibration: n_labels ${k.n_labels}, n_test ${k.n_test}, tp ${k.tp} fn ${k.fn} tn ${k.tn} fp ${k.fp}`);
  io.out(`test split sha256: ${k.test_split_sha256}`);
  io.out(r.gate === null ? 'gate: decisive allowed (TPR and TNR >= 0.90)' : `gate: side signal only (${r.gate})`);
  io.out(`written to ${r.file}`);
  return 0;
}

async function diffMain(argv: string[], io: Io): Promise<number> {
  const a = parseArgs(argv, {});
  if (a.positionals.length !== 2) throw new CliError(DIFF_USAGE);
  io.out(await evalDiff(resolve(a.positionals[0]!), resolve(a.positionals[1]!)));
  return 0;
}

export function makeEvalCommand(deps: EvalCommandDeps = {}): Command {
  return {
    name: 'eval',
    summary: 'The eval kit: case folder, run a variant N times, grade by id@version, diff, trajectory, upload, grader prove, judge calibrate, judge upload',
    usage: USAGE,
    async main(argv, io) {
      const [sub, ...rest] = argv;
      switch (sub) {
        case 'case':
          return caseMain(rest, io);
        case 'run':
          return runMain(rest, io, deps);
        case 'campaign':
          return campaignMain(rest, io, deps);
        case 'grade':
          return gradeMain(rest, io, deps);
        case 'diff':
          return diffMain(rest, io);
        case 'trajectory':
          return trajectoryMain(rest, io);
        case 'upload':
          return uploadMain(rest, io, deps);
        case 'cost':
          return runCostMain(rest, io, deps);
        case 'review-batch':
          return reviewBatchMain(rest, io, deps);
        case 'workflow-labels':
          return workflowLabelsMain(rest, io, deps);
        case 'grader':
          return graderMain(rest, io);
        case 'judge':
          return judgeMain(rest, io, deps);
        default:
          throw new CliError(`${sub ? `unknown eval command: ${sub}` : 'give an eval command'}\n${USAGE}`);
      }
    },
  };
}

export const evalCommand: Command = makeEvalCommand();
