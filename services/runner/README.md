# @itera/runner — sandboxed agent runner

The runner executes ONE agent on ONE benchmark scenario, records each tool call, takes the patch, and grades the patch with `services/evaluator`.

## Step 1: the local CLI (`tma`)

`tma` runs the same sandbox, gateway and grader as the hosted worker on your machine, with YOUR model key. Only numbers leave the machine: `result.json` is `tma-local-result/1` (no actions, no patch, no stdout, no key). Send it with `tma upload`. The result shows on TestMyAgent with a **Self-declared** badge: "Run on the owner's machine. TestMyAgent did not run or verify it."

**You need:** Linux or macOS with `git`, Node 22 or later, and a Docker CLI that can reach a Docker daemon (`docker version` shows a server). `tma grade` and `tma run` need Docker; the other commands do not. The CLI moves files in and out of its containers with `docker cp` (no bind mount), so it also works inside a container that has the host socket (`-v /var/run/docker.sock:/var/run/docker.sock`). Disk: about 50 MB for the install and about 700 MB for the sandbox image.

```bash
# 0. once: get the runner (the runner and evaluator workspaces only: about 10 s, 50 MB)
git clone --depth 1 https://github.com/devfellowship/itera-certificacao-onchain
cd itera-certificacao-onchain
npm ci --omit=dev --no-audit --no-fund -w @itera/runner -w @itera/evaluator
cd services/runner
alias tma="npx tsx $PWD/src/cli/tma.ts"       # or: npm run tma -- <command>

# 1. once: sign in, and create the agent that your results belong to
tma login                     # prints a code and a URL: open the URL, sign in with DFL, check the code, click Allow
tma agent create --name "my-harness" --model deepseek/deepseek-v4.1-flash   # prints the agent id
tma tasks                     # the curated tasks of this runner (slug and version), offline

# 2a. your own harness: TMA writes the workspace, your harness edits it, TMA grades it
tma workspace --task tsk_webhook_dup --dest ./ws                    # public files + INSTRUCTION.md; no hidden tests; no Docker
my-harness --dir ./ws "$(cat ./ws/INSTRUCTION.md)"                  # anything you want; only src/** is graded
tma grade --task tsk_webhook_dup --workspace ./ws --agent <agent id> --model deepseek/deepseek-v4.1-flash \
    --wall-s 120 --cost-usd 0.05 --out result.json                  # --wall-s and --cost-usd: what your harness spent

# 2b. or let opencode do it in the TMA sandbox, with YOUR key
export OPENROUTER_API_KEY=...                                       # YOUR key (OPENCODE_GO_API_KEY for opencode-go/<model>)
tma run --task tsk_webhook_dup --agent <agent id> --agent-dir examples/sample-agent \
    --model deepseek/deepseek-v4.1-flash --repeat 3 --out result.json

# 3. send the numbers
tma upload result.json --dry-run      # prints exactly the body that upload sends, and asks the API if it is valid
tma upload result.json                # inserted | updated | unchanged, the evaluation id and its URL

# 4. (optional) remove a result you uploaded
tma evaluations delete <evaluation id>          # shows it, asks y/N; --yes skips the question
```

### Or without a clone: the image `ghcr.io/devfellowship/tma-local` and the launcher `npx @devfellowship/tma`

The same CLI ships as one image (plan TMA L10, Q3 = A). It holds the CLI, the evaluator, the contracts, the curated tasks and the sandbox build context. You need Docker only (Docker Engine 24+ or Docker Desktop) and, for the launcher, Node 18+.

```bash
npx @devfellowship/tma@0.1.0 login          # the same commands as above: tma <command> [flags]
npx @devfellowship/tma@0.1.0 launcher-info  # the image digest, its signature check, what it mounts
npx @devfellowship/tma@0.1.0 grade --task tsk_webhook_dup --workspace ./ws --agent <agent id> --model <model> --out result.json
```

**What the launcher does.** It runs `ghcr.io/devfellowship/tma-local@sha256:<digest>`: the digest is pinned in the npm package at publish time (`image.json`; the git copy keeps `null` and refuses to run without `TMA_LAUNCHER_IMAGE`). When `cosign` is installed, it verifies the image signature first (the identity is this repo's `tma-local.yml` workflow on `main`) and refuses an image that does not verify; `TMA_REQUIRE_SIGNATURE=1` makes `cosign` mandatory. It runs the image with `docker run --rm --init`, as your uid, with your current folder (same path) and `~/.config/tma`. Give paths inside the current folder: the launcher refuses an absolute path outside it. Your model key goes by NAME (`-e OPENROUTER_API_KEY`, never in argv), and only to `tma run`. `TMA_LAUNCHER_DRY_RUN=1` prints the full `docker run` command and stops.

**The Docker socket (read this).** `tma run` and `tma grade` start the sandbox, gateway and grader containers, so the launcher mounts your Docker socket for those two commands and for `tma eval run` and `tma eval grade` only (`login`, `agent`, `tasks`, `workspace`, `upload`, `evaluations`, `eval case` and `eval diff` never get it). **Access to the Docker socket is root-equivalent on your machine**: a process that has it can start any container with any host folder. The launcher prints this warning before each of those commands. Tainan decided this trade on 2026-10-27 (Q `37d5c296` = A, TG 24503): the socket is acceptable for the LOCAL runner, on the participant's own machine, because it is the easiest form to adopt. The containers that run untrusted code (the agent sandbox, the model gateway, the grader, the MCP sidecars) never get the socket, locally or hosted: `src/docker-socket.guard.test.ts` fails on a socket, a bind mount or `--privileged` in any of their argv builders. Your socket never goes to TestMyAgent: a hosted run uses TestMyAgent's machines. (On the hosted side the trusted worker container has the socket of its own host, as described in "Step 2"; the hosted API and web apps have no Docker mount.)

**The safety bar of the image**, and where each item is checked:

| Item | How |
|---|---|
| No secret, no DFL credential, no private task data in any layer | `tma-local/leak-check.py` on the final file system AND on each layer of `docker save` (CI `tma-local.yml`; its `--self-test` plants a key, a CA bundle, a `.env` and a session file and must fail). Only `services/runner`, `services/evaluator`, `packages/contracts` and `benchmarks/` are copied; the unit tests (fake key shapes) are removed in a build stage, so no layer holds them. The image config holds 5 env names only (CI diff). |
| Pinned base image | `node:24-bookworm-slim@sha256:…`; the docker CLI tarball is checked with `sha256sum`. |
| Non-root | `USER 10001:10001` in the image (CI checks it); the launcher runs it as YOUR uid with the socket's group. On Docker Desktop the socket in the VM is root-owned, so `run` and `grade` run as root inside the container there. |
| Resource limits | Every sandbox container: memory, memory-swap, CPUs, pids, `--cap-drop ALL`, `no-new-privileges` (`sandbox.ts`, `grade.ts`, `mcp-sidecar.ts`). The launcher container: `--memory 4g --pids-limit 2048 no-new-privileges`, `--cap-drop ALL` when not root. |
| Cleanup on exit | A normal end or an error removes the run's containers in a `finally`. On Ctrl-C, `docker stop` or SIGTERM, `src/cli/cleanup.ts` removes the containers (with their volumes) and the network of this process's own runs, in two passes, then exits 130 / 143. `--rm` removes the launcher container. |
| Signed, SBOM, provenance | `cosign sign` keyless (GitHub OIDC), `sbom: true`, `provenance: mode=max` (buildx). npm trusted publishing (OIDC) with `--provenance`. |

**Docker-only form** (no Node, no launcher; Linux):

```bash
docker run --rm -it --init -u "$(id -u):$(id -g)" --group-add "$(stat -c %g /var/run/docker.sock)" \
  -v /var/run/docker.sock:/var/run/docker.sock -v "$PWD:$PWD" -w "$PWD" \
  -v "$HOME/.config/tma:/tma-config" -e TMA_CONFIG_DIR=/tma-config -e HOME=/tmp -e OPENROUTER_API_KEY \
  ghcr.io/devfellowship/tma-local@sha256:<digest> <command> [flags]
```

**Release.** CI (`.github/workflows/tma-local.yml`) builds and checks the image on every PR. On `main`, when the version of `services/runner/package.json` is not on GHCR yet, it pushes the image and signs it. The job `npm-publish` (environment `npm-publish`, branch `main` only) then publishes the launcher with the verified digest by npm trusted publishing (OIDC, no npm token anywhere), when the repo variable `NPM_TRUSTED_PUBLISHING` is `1`; otherwise it writes "npm launcher publish skipped" and succeeds. A published version never changes: to release, bump the version in `services/runner/package.json`, `tools/tma-launcher/package.json` and `tools/tma-launcher/image.json` together (CI refuses a mismatch). The launcher is Apache-2.0 (`tools/tma-launcher/`); the image content stays proprietary, with the use license `/app/LICENSE-USE.md`.

What to expect:

- **`tma login`** prints `https://testmyagent.com/cli?code=ABCD-EFGH`. Open it on any device, sign in with DFL, check that the page shows the same code, and click **Allow**. The CLI then stores a 24 h session in `~/.config/tma/session.json` (mode 600; `TMA_CONFIG_DIR` changes the folder). The code expires after 10 minutes. `tma logout` revokes the session.
- **The sandbox image** is built by the CLI the first time that `grade` or `run` needs it (about 1 minute). Its tag is `itera-runner-sandbox:<hash of sandbox/>`, so a change to `sandbox/` builds a new one. Set `ITERA_SANDBOX_IMAGE` to use an image that you built or pulled.
- **`grade` and `run`** print one row per run (status, score, the five score parts, wall time, cost, cost source, error) and the mean. Upload the same file again and the API answers `unchanged`; it does not add a second row. One agent, one task and one model make ONE evaluation: a new result for the same three (for example a `run` after a `grade`) answers `updated` and replaces the numbers. Use a second agent to keep both.
- **`tma evaluations delete <id>`** removes ONE of your self-declared evaluations and its runs, through `DELETE /evaluations/:id`. It shows the evaluation and asks first (`--yes` skips the question; without a terminal, `--yes` is required). Only the owner can delete it: another user's id answers `not found`. A hosted evaluation (TestMyAgent ran it) cannot be deleted. The delete cannot be undone.
- **A run that ends with `0 tool calls` and error `timeout`** usually means that the model API refused the calls (a wrong model id, a bad key, or a spent quota). Check your key and your quota with the provider, then run again.

`--task-dir <folder>` selects a private task folder on your disk instead of `--task` (it never leaves the machine; only its digests go into the result). MCP tasks run hosted only. The patch, the actions and the evidence manifest go to `./tma-runs/<run-id>/`, for you only. `src/run-once.ts` is an alias of `tma run` (`--scenario` works as `--task`). An agent that has the learn MCP can upload without `tma login`: the MCP tool `create_tma_local_result` takes the same file.

### The eval kit: `tma eval case|run|grade|diff|trajectory|upload`

Plan `20261112-tma-c3-eval-repo-kit-docs` T3. A case manifest (`tma-case/1`, from the private eval repo) becomes a case folder on your host. A variant runs N times in the same sandbox as `tma run`, and the case graders grade each run by `id@version` with the hosted grader. Everything stays on the host; `tma eval upload` (T4) sends the numbers.

```bash
tma eval case  --case cases/fix/red-ci/webhook-dup-replay/case.json --dest ./case   # case.json, case.lock.json, input/, runs/
tma eval run   --case ./case --variant solution.variant.json --repeat 3               # runs/<variant sha12>/<run-id>/
tma eval grade --case ./case                                                          # grade again: ADDS a grading to each run
tma eval diff  ./case/runs/<baseline sha12> ./case/runs/<variant sha12>               # scores, prediction, code diff
```

- **Variant** (`tma-variant/1`): `kind: "patch"` grades a fixed output (a reference solution, a recorded output, or `"patch": null` for no change; no model, no key). `kind: "agent"` runs opencode with an agent folder and a model (your key, as `tma run`). A non-baseline variant needs a written `prediction` before it runs; the kit keeps it in `prediction.md` and refuses a changed prediction later. A baseline has `change_kind: "none"` and no prediction.
- **Private case, executor model** (TMA-EXECUTOR-MODEL-A11; `src/cli/eval/executor-model.ts`): the case set is private by default. Before a model reads a case, the kit checks the model id against the A11 reader list (ADR-1 of `20261112-dfl-os-eval-cases-from-real-tasks`: the fleet Claude models, local `ollama/` or `local/`, z.ai GLM per Q `9d3a68ce`, `codex/gpt-5.6-sol` per Q `7c570836`, `opencode-go/*` per Q `e7cf56b1`) and refuses `executor_model_not_allowed_for_private_text` with no model call, no key read, no run folder and no ledger line. It runs in `tma eval run` (agent variant), in `tma eval campaign charge --model`, and in the `tma route nightly` run path (a route whose model is off the list gets one `run_error` and counts no run). `--public-set` lifts it for a public set. The judge model has its own list (`judge.ts`, A11 Q1 = B). The check reads the model id and the route (`src/cli/eval/private-route.ts`). In the kit sandbox only `opencode-go/*` passes, because every other id goes through OpenRouter. A driver outside the kit names its route with `campaign charge --route`. The judge route rule: a judge reads private text only through a local route (`alien01`, `local`); `--provider openrouter` needs `--public-set`.
- **Graders**: built in, `hidden-tests@<evaluator version>` (the evaluator in the grading sandbox; its `code_sha256` is the evaluator digest). A grader that the kit does not have at the exact version is "not measured" (`infra_ok: false`), never a pass or a fail. A failed hard gate scores the case 0.
- **Integrity**: a case folder whose `case.json` or task bundle changed after `tma eval case` is refused, and so is a run folder whose `patch.diff` changed.
- **A trace_review case** links its recorded output (`--recorded <patch>`) and `tma eval grade --case <dir>` grades it; it runs nothing.
- Example: [`examples/eval/tsk_webhook_dup/`](examples/eval/tsk_webhook_dup/README.md).

#### Trajectory and upload: `tma eval trajectory|upload` (T4)

```bash
tma eval trajectory --from claude-code ~/.claude/projects/<project>/<session>.jsonl --root ~/repos --out t.json
tma eval trajectory --from opencode ./case/runs/<sha12>/<run-id>        # the run.json of an agent run
tma eval upload --case ./case --variant-dir ./case/runs/<sha12> --agent <agent id> --dry-run
tma eval upload --mode trace_review --case ./case --session <session>.jsonl --agent <agent id> [--label-file label.json] --dry-run
```

- **Trajectory** (`tma-trajectory/1`): one step per tool call: tool, family, status, error class, duration, target kind, a redacted target, and the sha256 of the arguments and of the result. The prompt, every model message, the arguments, the tool output and file bodies stay on the host. An agent run of `tma eval run` writes `trajectory.json` next to `run.json`.
- **Redaction** (`src/cli/eval/redact.ts`, the only writer of `target_redacted`): a path is made relative to `--root` and the session folder (home becomes `~`); a command keeps its program and the sub-command words of a known tool (`git pr view`) or the script path of any other program (`bash x/run.sh set`), never a flag, a value or free text; a URL keeps scheme, host and path; a search pattern with a space is a sentence and becomes `<pattern>`; a sub-agent call keeps only its type. Any value that looks like a credential becomes `<redacted>`. At most 120 characters.
- **Upload** sends one variant folder as one `tma-local-result/2` body (case, variant, comparison, every run with its graders and trajectory). The base agent comes from `--base-agent <file>`, else the case pin, else the agent folder of an agent variant. It refuses before any network call: a `case_key` with a dot or longer than 63, a replay case with no pin, a non-baseline variant with `change_kind: "none"` (a control output stays local), and any value that looks like a credential. `--dry-run` prints the exact body and, when you are logged in, asks the API to check it without a write.
- **A recorded session** (`--mode trace_review`, C3-T9): a Claude Code session of a trace_review case becomes ONE run (repeat 1) of the variant `recorded session`, the baseline of the case (`change_kind: "none"`, no prediction), with the redacted trajectory of the session and the latest `tma eval grade` of the recorded output, if there is one. The base agent is `--base-agent`, else the case pin, else the harness version and the model that the session file names. `--label-file` adds a human label `{grader_id, version, pass, score?, labeler?, reason_code?, code_sha256?}` as one grader result of kind `human` (decisive only when the case lists that grader at that version; without a grade, the label decides the run). `labeler`, `reason_code` or the case task summary make the body `tma-local-result/3`; else it is `/2`. To add a label to a run that is already uploaded, send `--label-file <file> --label-only`: the API finds the same run and adds one grader row. Without `--label-only` every grader of the body gets a new row (a re-grade).
- **Through `tools/tma-launcher`**: the container sees only the current folder (and the config folder). Run `tma eval trajectory` from a folder that holds the session file (for example `cd ~/.claude/projects/<project>`), and give `--root` folders under it.

### Apply an approved model route: `tma route pr|rollback|mark|list|recheck`

Plan `20261112-tma-c8-routing-from-evals` T4 (ADR-1, ADR-2). A person approves a route in the studio (the studio writes only the verdict). claude-main or a person then runs `tma route pr`: it edits ONE file of a local `dfl-infra` checkout, keeps the old value as the rollback line, and opens the PR. The studio never runs this.

```bash
# What the PR would change, with nothing written and no git or gh run:
tma route pr --route-file examples/route/route.approved.json --targets examples/route/targets.json \
  --repo-dir examples/route/infra --dry-run
# The real run, on a clean checkout of dfl-infra on an up-to-date master:
tma route pr --route <route id> --targets ../dfl-evals/routes/targets.json --repo-dir ../dfl-infra
# After the merge and the README apply step (install -D -m 0644 + sha256sum compare):
tma route mark --route <route id> --state live --pr https://github.com/devfellowship/dfl-infra/pull/<n>
# Undo a live route: a PR that writes rollback_value back, then mark it rolled_back:
tma route rollback --route <route id> --targets ../dfl-evals/routes/targets.json --repo-dir ../dfl-infra
```

- **Inputs.** The route row is `tma-route/1` or `tma-route/2` (closed schemas `packages/contracts/schemas/route-v1.schema.json` and `route-v2.schema.json`, the columns of `eval_routes`; the API answers `tma-route/2`, which adds `live_at`, `rollback_pr_url` and `rolled_back_at`): `--route-file <json>`, or `--route <id>` that reads `GET /routes/:id` with your `tma login` (task T2; 404 until it ships). `--targets` is the flag map `dfl-route-targets/1` (`dfl-evals` `routes/targets.json`); its `file` paths are relative to `--repo-dir`.
- **Targets.** `env:<FLAG>` replaces the single `FLAG=<old>` line and writes above it `# route <id> (<use case>): <old> -> <new>; verdict ... under the <rule> rule, n=..., policy ...; approved by <actor> <date>` and `# rollback: <FLAG>=<old>  (tma route rollback <id>)`. A later route for the same flag replaces that block; every other comment stays. `claude-md:<row>` replaces the model cell (`` **`value`** ``) of the one table row that starts with `row_prefix`.
- **Refusals (exit 2, one line, nothing written).** `pr`: the state is not `approved`; `n < 5`; the verdict does not pass under the picked rule (absolute: `same`|`close`, relative: `better`|`same`); the use case has no target, or another target, in the map; the value is not allowed by the map; the file value is not `rollback_value` (the file moved since approval: re-approve); the new value equals the current one; 0 or 2+ matching lines or rows; a dirty checkout. `rollback`: the state is not `live` or `needs_check`; `rollback_value` is null; the file does not hold the route value.
- **Without `--dry-run`**: `git checkout -b route/<use case with / as ->/<id8>` (`-rollback` for a rollback), commit, `git push -u origin`, `gh pr create --base <base>` (default `master`). It prints the PR URL and the `tma route mark` line. The PR body names the route id, the use case, the rule, the verdict, `n`, the evidence run ids, the policy version, the approver, the rollback line and the apply step.
- Fixtures: [`examples/route/`](examples/route/) (a copy of the flag map, an approved and a live route, and a fixture infra tree).
- **Swap (a target that another route already holds; Q d881e5df = C).** Nothing changes live without a person. The flow is: `tma route pr --route <id>` (API mode) reads `GET /routes?state=live` and `?state=needs_check` before any git; when another route is applied on the same target it opens a **draft** PR with a "Swap pending" section and registers the swap (`PATCH live` → `202 swap_pending`; it prints `route <id>: swap pending — route <old> (<state>) stays applied on <target>; ...`). → A person approves (or rejects) the swap on S12 (`POST /routes/:id/swap`, only a login with actor type `human`): the old route goes `rolled_back` and the new one `live` in one transaction. → Mark the draft PR ready and merge it. → Install. `--route-file` is offline and makes no swap check. `tma route mark --state live` prints the same swap line on a `202`.
- **Recheck (T5, ADR-7).** `tma route recheck --observed <tma-route-observation/1 file> --state <baseline file> [--dry-run] [--json]` runs daily. It reads `GET /routes?state=live`, compares the observation (written by a host collector) with the baseline it stored the first time it saw each route, and with each route's agent. Triggers: `model_or_price` (model list or price digest), `task_mix` (the pair's 14-day share moved more than 10 points), `grader_version` (a grader of the pair changed, came or went), `agent_change` (harness commit, rules or skills digest; a null on either side is unknown, never a trigger).
- A triggered route gets `PATCH /routes/:id/state {state: "needs_check"}` and one line `route <id> <pair>: needs_check (<kind>: <detail>; ...) marked|would mark (dry run)|NOT marked: <status> <code>`. It never runs git, never edits a route file, never calls `pr` or `rollback`. The state file is written atomically, also in a dry run. Exit 0 ok, 2 bad input (the state file stays), 3 the API refused a mark, 1 other. Examples: `examples/route/observation.json`, `examples/route/recheck-state.json`.
- **Budget (T6, ADR-7; Q 0515c7ed = A).** `tma route budget --tiers <tma-model-tiers/1 file> [--plan <n>] [--json]` derives the paid-run count from `GET /eval-runs` (`variant.agent.modelId` and `startedAt` of each row). A run is **not** paid when its model id (after `catalogModelId`, with one optional route prefix) starts with `ollama/` or `local/`, or is a fleet Claude model (`anthropic/claude-*`, bare `claude-*`, or in `PRIVATE_TEXT_JUDGE_MODELS`), or `tiers.json` lists it with tier `local`. Everything else is paid, including a model that `tiers.json` does not list (fail closed; it is reported as `unlisted`). `tiers.json` (top-level keys `schema` = `tma-model-tiers/1` and `models`, closed; a file with `format` is refused) has no provider field, so this is the rule. Caps: total **200** (A11 Q2, hard; `TMA_BUDGET_TOTAL` can only lower it), night 10 (last 24 h; `TMA_BUDGET_NIGHT`), month 60 (UTC calendar month; `TMA_BUDGET_MONTH`). With `--plan n` (paid runs about to start) it exits **2** and prints `refused: total_cap|night_cap|month_cap: have ..., planned ..., cap ...` when the count would pass a cap; exactly at the cap is allowed. Exit 0 ok, 1 other (API refusal, a row without a model id, a bad env cap). **Known gap:** the API caps `/eval-runs` at the 500 newest rows, so a truncated answer is refused (`runs_truncated`, exit 1) because the paid count would be a lower bound; the API needs a count endpoint. Code: `src/cli/route/budget.ts`.

- **Nightly (T6, ADR-2, ADR-7).** `tma route nightly --golden-dir <dfl-evals checkout> --tiers <tiers.json> --agent-dir <dir> --work-dir <dir> --state <state.json> [--agent <tma agent id>] [--task-dir <dir>] [--repeat 3] [--dry-run] [--skip-local] [--json]` runs each night. For each route in `GET /routes?state=live` it reads `sets/golden/<type>/<subtype>.jsonl` (only `tma-golden-row/1` rows `{schema, case_key, state, approved_by}` count; a legacy row is ignored; one `draft` row refuses the set) and each `cases/<type>/<subtype>/<case_key>/case.json` (valid `tma-case/1`, `split` golden). **Held out, in code:** from the ONE `GET /eval-runs` read that the budget also counts, it finds the route's `evidence_run_ids`, then their cases in `GET /eval-cases`; a golden case that shares a `case_key`, a `pin_sha256` (`originPinSha256`) or a task (the tma-task slug vs `taskSlug`) with an evidence case skips the route (`golden_not_held_out`); evidence it cannot see skips it too (`held_out_unprovable`, fail closed). `--skip-local` skips an `ollama/` or `local/` route (`local_model_host_down`). **Budget:** a paid route plans cases x repeat runs; the paid rows + `unuploaded_paid_runs` of the state + the routes planned before it tonight + this route go through `checkBudget` (the same caps as `tma route budget`, night cap 10 by default); a refusal skips the route (`budget_refused: ...`) and the command exits 2 at the end. A free route plans 0 and is never refused. **Run:** a fresh case folder per night under `<work-dir>/<route id8>/<night stamp>/<case_key>`, one baseline agent variant (`--agent-dir`, the route's `model_id`) `--repeat` times (1..10, default 3) through `runVariant`, then the `tma eval upload` path (`buildEvalUpload` + `postResult`, `--agent` = the TMA agent). An upload failure adds the paid runs to `unuploaded_paid_runs` (they stay counted until a person uploads them and lowers the number) and exits 3. **Verdict:** bars from `use-cases/<type>/<subtype>/profile.json` (`absolute_bars`, `min_runs_per_cell`, `relative_margin_points`), else 95/85, 5, 5. `absolute`: `absoluteVerdict` of tonight's runs; `SAME`/`CLOSE` pass (the stored verdicts `same`/`close`), `NOT YET` is a drop, `refused` is no verdict. `relative`: the first night with enough runs stores the scores as the baseline (`baseline_recorded`); later nights run `relativeVerdict(baseline, tonight)` and only `worse` is a drop (`tie` = the stored `same`). A drop gets `PATCH /routes/:id/state {state: needs_check}`; a route value or file is never changed. One line per route, then `nightly status=ok|refused|error routes= ran= dropped= marked= skipped= paid_planned= paid_total=<n>/<cap>`. The state file `tma-route-nightly-state/1` is closed and written atomically, also in `--dry-run` (which runs, uploads and marks nothing) and after a refusal. Exit 0 ok, 2 usage/invalid input/budget refusal, 3 an API refusal of a mark or an upload, 1 other (a run error, a truncated `/eval-runs`). Code: `src/cli/route/nightly.ts`, `src/cli/route/nightly-run.ts`.

## What one run does

1. **Workspace (trusted side).** The runner reads the task contract (`benchmarks/<scenario>/task.json`, or any task bundle, see `services/evaluator/README.md`) and copies ONLY its `environment/` plus the public tests (`tests/public/`) to a temp dir. It does not copy the monorepo, the evaluator, the hidden tests or `solution/`. It copies the agent's `AGENTS.md`, `CLAUDE.md` and `skills/` (to `.opencode/skills/`, where opencode finds project skills). Nothing else from the agent directory goes in. It runs `npm ci --ignore-scripts`, so the agent can run the public tests without network. A baseline git commit records the start state.
2. **Sandbox.** The runner creates a new container from `sandbox/Dockerfile` and a new `--internal` Docker network for this run. It copies the workspace in with `docker cp` (no bind mount, no Docker socket). The container runs `opencode run --pure --format json -m openrouter/<model> "<the task instruction.md>"`.
3. **Trace.** opencode writes one JSON event per line. Each `tool_use` event becomes one action: `seq`, `tool`, `target` (file path relative to the workspace, shell command, or pattern; max 300 characters), `ok`, `occurredAt`.
4. **Patch.** The runner copies the tree back, drops the agent's `.git` and `node_modules`, and diffs the tree against ITS OWN baseline repository. The runner never runs git with the agent's `.git`: a planted hook, `core.fsmonitor` or filter could run commands on the worker.
5. **Grade (in grading containers, see "Grader sandbox").** The evaluator orchestrates on the trusted side: it installs the lockfile with `npm ci --ignore-scripts` and a scrubbed environment, applies the patch with git, checks the scope against `editable_paths` / `protected_paths`, and computes the score. Only the verifier command of `task.json` runs in a container, a fresh one per suite.

## Sandbox — what is enforced and what is not

| Control | Enforced | How |
|---|---|---|
| No Docker socket, no host mounts | Yes | `docker create` has no `-v`/`--mount`; files go in and out with `docker cp`. |
| No secret in the sandbox | Yes | The sandbox gets no environment secret. The model key lives only in the run's **model gateway** container (one per run), which adds the `Authorization` header to each upstream request. The sandbox config uses the placeholder key `sandbox-has-no-key`. |
| No direct internet | Yes | Each run has its own `docker network create --internal` network: no gateway, no NAT. Measured: `https://example.com`, `https://1.1.1.1` and `https://openrouter.ai` all time out from the sandbox. |
| Only the model API is reachable | Yes | The only other container on the run network is the gateway (`sandbox/model-gateway.mjs`). It forwards plain-HTTP requests under `/api/v1/` to `https://openrouter.ai` and answers `403` to every other path and to every `CONNECT` tunnel. |
| Runs cannot reach each other | Yes | One network and one gateway per run, both removed after the run. |
| Privileges and resources | Yes | `--cap-drop ALL`, `no-new-privileges`, non-root uid 10001, `--memory 2g` (no swap), `--cpus 2`, `--pids-limit 512`. |
| Wall limit | Yes | 300 s (`ITERA_RUN_WALL_MS`), then `docker kill`. The partial tree is still diffed and graded. |
| Which model the agent calls | **No** | The gateway forwards any `/api/v1/` call. The agent can call another OpenRouter model inside the 300 s. |
| Model cost per run | Yes (hard cap) | The gateway reads OpenRouter's `usage` (tokens + `cost` in USD) of every response and keeps the run's total. When the total reaches `ITERA_RUN_MAX_COST_USD` (default 0.50), it answers `402` to every further model call; the run ends `timeout` with the error `model cost cap reached: ...`. A call already in flight can finish, so the total can pass the cap by the cost of that one call. |
| What the agent sends to the model | **No** | The workspace content goes to the model provider. The workspace holds only the public fixture and the agent's own files. |
| Reading the key's metadata | **No** | `GET /api/v1/key` answers with the key's label and usage, not the key value. |
| Grading integrity against a hostile patch | **Partly** | See "Grader sandbox" below: the scope verdict and the score are computed outside the container, the test files and the test framework are read-only, and the report is cross-checked with the exit code. The patched code still runs in the same process as the tests. |
| Sandbox escape through a kernel or runtime bug | **No** | This is a plain `runc` container. gVisor or a VM would be stronger. |

## Grader sandbox (ADR-9) — what is enforced and what is not

Grading executes code that the agent wrote (`src/**`) and, for a user task, tests that a user wrote. `src/grade.ts` runs each verifier suite (`public-baseline`, `public-after-patch`, `hidden`) in its OWN new container from the sandbox image. Nothing carries over from one suite to the next. Proven by `src/grade.integration.test.ts` (CI, real Docker) with the probe task `test-tasks/escape-probe`, whose five hidden tests try each forbidden action: all five fail.

| Control | Enforced | How |
|---|---|---|
| No network | Yes | `--network none`. Probe: `fetch('http://1.1.1.1/')` fails. |
| No Docker socket, no host path | Yes | Only two anonymous volumes (`/workspace`, `/out`), filled with `docker cp`. Probe: `/var/run/docker.sock` does not exist. |
| No worker environment | Yes | `docker create` gets only `HOME=/tmp CI=1 NPM_CONFIG_OFFLINE=true NPM_CONFIG_UPDATE_NOTIFIER=false`. Probe: `DATABASE_URL` is empty although the worker has it. The trusted-side `npm ci` and git also run with a scrubbed environment, and a bundle with `.npmrc`/`.yarnrc` is refused (a `.npmrc` can expand `${VAR}` into a registry request). |
| Read-only root filesystem | Yes | `--read-only`, `--tmpfs /tmp` (256 MB). |
| User | Yes | uid 10002: not root and not the agent's uid 10001. `--cap-drop ALL`, `no-new-privileges`. |
| Tests, config and test framework not writable | Yes | The workspace is root-owned, mode `go-w`. Only the top directory (sticky, vite writes its bundled config there) and `node_modules/.vite` (sticky, vitest cache) accept new files. Probe: writing `node_modules/vitest/package.json` and planting a file in `tests/hidden/` both fail. |
| Hidden tests only after the patch is frozen | Yes | They exist only in the `hidden` container; the agent sandbox never has them. |
| Scope verdict and score outside the container | Yes | The patch is applied with git on the worker (`--no-renames`: a rename out of `tests/` counts; a symlink in the patch is a violation). The container only returns a report. |
| Resource limits | Yes | `--memory` = `--memory-swap` (min of task `memory_mb` and `ITERA_SANDBOX_MEMORY`), `--cpus` (min of task `cpus` and `ITERA_SANDBOX_CPUS`), `--pids-limit`, `--ulimit nofile=1024`, `--ulimit fsize=256 MB`, wall limit = task `verifier.timeout_sec` then `docker kill`. |
| Report not forgeable to a full pass | **Partly** | The report file is written by the vitest process, which is the same uid as the patched code, so the patched code CAN overwrite it. The evaluator trusts a report only when it agrees with the verifier exit code (vitest exits 0 if and only if no test failed); a disagreement is `report_mismatch` → error → no score. A forged full pass therefore also needs exit code 0. A forged partial count on a failing suite is still possible. |
| Patched code tampering with the test framework in memory | **No** | The patched module is imported by the tests, in the same process. It can monkey-patch `expect` and make assertions pass. This is true of every in-process JS verifier (Harbor and SWE-bench share it). The manifest lists it under `limitations`. |
| Pinned environment | Yes | Install = `npm ci` from the lockfile (lockfile `resolved` URLs must be on `registry.npmjs.org`). The manifest records `environment` (image name + image Id, install argv, lockfile sha256), `environment_digest` (sha256 of it), `evaluator_digest` (sha256 of the evaluator sources) and `evaluator_commit` (`ITERA_GIT_COMMIT`, null when the deployment does not set it). |
| Kernel or runtime escape | **No** | Plain `runc`. gVisor or a VM would be stronger. |

**Validation gate for user tasks.** `validateTaskInSandbox` (services/evaluator `validateTask` with the sandbox executor) checks: (i) on the untouched environment at least one hidden case FAILS; (ii) with `solution/` applied the patch is in scope and every public and hidden case PASSES; (iii) (ii) gives the same result 3 times; (iv) every verifier run ends inside `verifier.timeout_sec`. The result has counts only, never test names.

## Step 2: the worker (`src/worker.ts`)

The worker runs the shared-contract job protocol:

1. **Claim.** `UPDATE runs SET status='running', phase='preparing', claimed_at=now(), worker_id=$1 WHERE id = (SELECT id FROM runs WHERE status='queued' ORDER BY started_at FOR UPDATE SKIP LOCKED LIMIT 1)`. `ITERA_RUNNER_CONCURRENCY` slots (default 2).
2. **Load.** `agent_versions.files` (lane C snapshot) and `agents.model`. Only `AGENTS.md`, `CLAUDE.md` and `skills/**` are written; other paths are skipped; the total is capped at 512 KB.
3. **Model key.** ITERA pays the model tokens (Tainan TG 20967): a run without its own key uses ITERA's platform key `ITERA_RUNNER_OPENROUTER_KEY`. BYOK stays possible: when `POST /runs` gets `modelApiKey`, the API seals it into `runs.model_api_key_enc` (AES-256-GCM, key = HKDF-SHA256 of `ITERA_RUN_KEY_SECRET`) and the worker uses that key instead. A sealed key that does not open is `infra_error` — never a silent switch to the platform key. Either key goes only into the run's gateway container. The finish transaction and the reaper set `model_api_key_enc` to NULL.
4. **Phases.** `agent_running` → `grading` → `done`.
5. **Finish (one transaction).** `status`, `evidence_manifest` (the evaluator manifest plus a `runner` block: model, tool-call count, tokens, cost, wall time), `model_cost_usd` / `model_tokens_in` / `model_tokens_out` (the gateway's measure, from OpenRouter accounting; `db/migrations/0006_run_cost.sql`), `score_total`, `completed_at`, an `observations` row (`mode='observed'`, `output_artifact_ref='patch.diff'`, the patch as content), the stored outputs (below) and the `run_actions` rows.
   **Stored outputs (plan TMA L17, task L17a).** When the agent ran, the worker also stores one `observations` row per output (`output_artifact_ref='artifact:<path>'`, `response_digest` = sha256 of the raw bytes): `result.json` (format `tma-run-result/1`, built from the final outcome), `agent/stderr.txt` (the sandbox stderr tail, when not empty), `agent/trace.jsonl` (the opencode stdout, cut at a line boundary over the per-file cap) and `files/<path>` for each file the agent added or modified (allowlisted extensions only; `node_modules/`, dot segments and symlinks are never stored). Caps: 512 KiB per file, 2 MiB and 25 artifacts per run; every text output passes the secret scan first. The rules are the shared module `packages/contracts/run-artifacts.js` (`src/run-artifacts.ts` is the collector); the API serves them to the run owner on `GET /runs/:id/artifacts`. The grader report is never stored (it can name hidden tests). A grading failure keeps the outputs; a run that failed before the agent started has none. A self-declared run (`tma upload`) stores nothing: `tma-local-result/1` is numbers only (plan ADR-1).
6. **Status.** wall limit → `timeout`; empty patch → `fail`; out-of-scope patch → `invalid`; **a suite that executed 0 tests (public baseline, public after patch, or hidden) → `infra_error` with score 0** (the evaluator falls back to an empty suite when the vitest report does not parse, so 0 tests means "not measured"); grader failure or evaluator errors → `infra_error`; else `pass` when the score is above 0, `fail` otherwise.
7. **Recovery and redeploys.** On SIGTERM the worker stops claiming and waits up to `ITERA_RUNNER_DRAIN_MS` (420 s, below the 480 s grace period of step 8) for in-flight runs, then exits. At boot it checks liveness by worker: a worker is live when its host (the part of `worker_id` after `@`, the worker container's short id) is a running container. A run left `running` by a dead worker is requeued once as a free retry (`error = 'requeued after a runner restart'`); a second loss is `infra_error`. Sandbox, gateway and grader containers and run networks are removed only when their run (the uuid in the name) is not `running` or its worker is not live, so a booting worker never touches the runs of a draining one (`src/orphans.ts`). Every minute the worker also reaps runs claimed more than `ITERA_RUNNER_STALE_MS` (15 min) ago.

8. **Deploys must drain, not overlap.** The boot recovery in step 7 no longer needs the previous replica to be gone (it spares the runs of a live worker), but stop-first keeps two workers from running at the same time. The Dokploy app `itera-agent-credentials-runner` therefore runs with swarm update order **`stop-first`** and a **stop grace period of 480 s** (Dokploy fields `updateConfigSwarm.Order` and `stopGracePeriodSwarm = 480000000000` ns; set 2026-10-12). On `SIGTERM` the worker stops claiming and waits for its in-flight runs (wall 300 s + grading), then exits; only then does the new replica boot. With the Dokploy defaults (`start-first`, 10 s grace) every deploy killed the in-flight run: on 2026-10-12 the new replica's `removeOrphans()` deleted the old replica's sandbox mid-run (`copy-out failed: RWLayer ... unexpectedly nil` → `infra_error`, run `3a53b90c`). A deploy now takes up to 8 extra minutes when a run is in flight. Check: `docker service inspect <svc> --format '{{.Spec.UpdateConfig.Order}} {{.Spec.TaskTemplate.ContainerSpec.StopGracePeriod}}'` → `stop-first 8m0s`.

The worker image (`services/runner/Dockerfile`, context = repo root) is Debian (glibc), like the sandbox image: the `node_modules` that the worker installs run inside the sandbox, and musl-built native packages (rollup, esbuild) do not load there. It holds `benchmarks/`, `services/evaluator`, this package, git, GNU tar and a static Docker CLI. It needs the host Docker socket. At boot it builds the sandbox image from `services/runner/sandbox/` with a content-hash tag, so a change there takes effect on the next deploy.

## Model routes (K10): OpenRouter or opencode go

The agent's model id picks the route of the run (`src/model-route.ts`):

| Model id | Route | Gateway upstream + path | Key (gateway only) | Cost |
|---|---|---|---|---|
| `opencode-go/<model>` (e.g. `opencode-go/deepseek-v4.1-flash`) | `opencode-go` | `https://opencode.ai` `/zen/go/v1/` (`ITERA_OPENCODE_GO_UPSTREAM`) | `OPENCODE_GO_API_KEY` (ITERA's subscription; a BYOK key is refused) | **derived**: tokens × the price table in `model-route.ts` |
| anything else | `openrouter` | `https://openrouter.ai` `/api/v1/` (`ITERA_MODEL_UPSTREAM`) | BYOK, else `ITERA_RUNNER_OPENROUTER_KEY` | **metered**: OpenRouter's own `usage.cost` |

- The sandbox's opencode uses its built-in `opencode-go` provider, pointed at the gateway by `sandbox/opencode.json` (`http://itera-gateway:3128/zen/go/v1`, placeholder key). The sandbox still holds no key.
- opencode go refuses a request without `x-opencode-session` (`MissingSessionID`). The gateway forwards the `x-opencode-*` headers that opencode sends and adds `x-opencode-session: itera-<run id>` when there is none.
- opencode go answers `usage` with tokens (and `prompt_tokens_details.cached_tokens`) but no USD. The gateway gets the model's price (`ITERA_PRICE_JSON`) and the meter computes `fresh input × input + cached × cacheRead + output × output`. The per-run cap (`ITERA_RUN_MAX_COST_USD`) applies to the derived cost too. A model without a price runs with cost 0 and `cost_source: "unpriced"`.
- `evidence_manifest.runner.route` and `.cost_source` (`metered` | `derived` | `mixed` | `unpriced` | `none`) record which one applied; the report must not mix metered and derived dollars without saying so.

**Benchmark runs without the payment flow.** `npx tsx src/bench-enqueue.ts --task <pack> --model <model id> [--agent-dir examples/bench-agent] [--wait]`, inside the runner container (it uses its `DATABASE_URL`), writes vendor `ITERA benchmark campaign` → agent → agent_version (files digest) → release_declaration → a `queued` run. The live worker runs and grades it like any other run. `examples/bench-agent/AGENTS.md` is the one agent file set of the DFL benchmark campaign.

**Results enter by ONE door: `POST /self-declared-results`.** A result that the hosted worker did not produce (the run happened on the owner's own machine, the task data stays there) is sent to the API with `tma upload` (body `tma-local-result/1`, schema `packages/contracts/schemas/local-result.schema.json`). The API validates the body, authenticates the owner and writes the evaluation and the run in one transaction, marked `result_origin = 'self_declared'`. The runner has no code that writes a result for a user: the operator CLIs `bench-import` and `bench-adopt` (they wrote `public.evaluations` and `public.runs` direct, as the `itera_api_service` role) were deleted (plan `20261026-tma-local-runner-and-self-declared-results`, ADR-3); git history keeps them. `bench-enqueue.ts` stays: it only queues a hosted run, and the worker grades it, so its result is a hosted result. Old `tma-bench-import/*` files go through `tma upload`, which converts them.

**The guard.** `src/result-writes.guard.test.ts` runs with `npm run test` in the `validate` CI job. It fails when (1) a file under `services/runner` other than the worker files writes SQL, or a worker file writes a table that is not on its list; (2) `public.evaluations` or `public.runs` is written outside the API's store layer (`apps/api/src/**/*.pg.ts`, `*store.ts`, `*repository.ts`) and the two worker files `jobs.pg.ts` and `bench-enqueue.ts`; (3) any source file names the `itera_api_service` role; (4) a new file under `services/runner` imports `pg`. A negative test feeds the guard the old `bench-import` insert and the other shapes and requires a violation for each. A new writer is a deliberate act: add it to the lists in the test, in the same PR, with the reason.

## Result provenance, rate limits and campaigns (K11)

**Provenance.** Each finished run records what produced its result (`db/migrations/0017_run_provenance.sql`, `src/provenance.ts`). Typed columns: `model_route`, `model_requested`, `model_effective` (the model id the upstream ANSWERED with), `model_provider` (OpenRouter `provider`, or the opencode go endpoint id), `model_cost_source`, `rate_limited`, `wall_ms`, `timeout_s`. `runs.provenance` (jsonb) holds the full record: agent commit + files, task id/version/contract digest, requested / answered models and providers, the sampling params of the first model call (temperature, max tokens, reasoning — never the messages), run profile and opencode version, runner commit (`ITERA_GIT_COMMIT` / `SOURCE_COMMIT`, else null) and runner source digest, sandbox image tag + Id, MCP image digests and seed digests, grader executor + environment digest, evaluator digest, CPU / memory / pids of the sandbox and each sidecar, and the limits (`timeout_s`, `wall_ms_cap`, measured `wall_ms`, `max_cost_usd`).

**Wall cap per task.** The agent wall cap is the task's `agent.timeout_sec`, capped by `ITERA_RUN_MAX_WALL_MS` (default 900 s). `ITERA_RUN_WALL_MS` is only the fallback when a task has no timeout.

**Upstream 429.** The gateway buffers the request body and retries an upstream `429` with backoff (`Retry-After`, else 2 s, 4 s, 8 s, 16 s; `ITERA_GATEWAY_429_RETRIES`, default 4). A 429 that survives the retries goes back to the agent and is counted as `rate_limited_final`. A run with `rate_limited_final > 0` that did not pass ends **`infra_error`** (unscored, error `upstream rate limit: ...`), never `fail` or `timeout`: the provider stopped the agent, so the run measured nothing about the model. Proven by `src/gateway.integration.test.mjs` (real gateway process, fake upstream).

**Campaign cap.** `bench-enqueue --campaign <id> [--cap-usd 2] [--reserve-usd 0.5]` creates the campaign in `bench_campaigns` on first use and, before each run, checks `spent + (in-flight OpenRouter runs + 1) × reserve ≤ cap` with the campaign row locked (`spent` = metered `model_cost_usd` of its finished OpenRouter runs). When the check fails it records `stopped_at` + `stop_reason` and exits 4; a stopped campaign refuses every later run. The reserve is the per-run cap, so no run can start that could take the campaign past the cap. opencode go runs are tagged with the campaign but spend subscription credit, so they do not count against the OpenRouter cap.

**Disk.** At boot the worker removes the `itera-runner-sandbox:*` tags other than the current one (`docker rmi` keeps a tag still in use).

## Run profile (Valkyrie-shaped)

The per-run configuration is a **run profile**, `profiles/<name>.json`, validated against `packages/contracts/schemas/run-profile.schema.json` (Ajv). Its boundaries and field names follow the Valkyrie agent contract (`vals-ai/Valkyrie` `docs/agents/agent-contract.mdx`, commit `68edd7ac`, AGPL-3.0: names reused, no code copied). `opencode` is the one built-in profile and reproduces the previous hard-coded behaviour byte for byte (`src/run-profile.test.ts`). `ITERA_RUN_PROFILE` selects another built-in profile.

| Valkyrie field | Profile field | opencode value |
|---|---|---|
| `name` | `name` | `opencode` |
| `install_cmd` (shell string) | `install_cmd` (argv, trusted side; npm needs `--ignore-scripts`) | `npm ci --include=dev --no-audit --no-fund --ignore-scripts` |
| `run_cmd` (shell string, `{placeholders}`) | `run_cmd` (argv; `{workspace}` `{model}` `{instruction}`) | `opencode run --pure --format json --dir {workspace} -m {model} {instruction}` |
| `final_output` (path) | `final_output` | `workspace-diff`: the tree is copied out and diffed against the runner's baseline |
| `output_artifacts` | `output_artifacts` | `trace` = stdout, opencode JSON events, optional |
| `install_egress` | `install_egress` | `registry.npmjs.org` |
| — (benchmark run policy; legacy `egress_allowlist`) | `run_egress` (ours) | `model-gateway` only |
| `secrets` (env name → secret store name) | `secrets` (names only; `inject_into` must be `gateway`) | `ITERA_UPSTREAM_KEY` ← the run's model key, gateway only |
| — | `timeouts` (ours) | install 180 s, run 300 s |
| — | `resources` (ours) | 2 cpus, 2048 MB, 512 pids |

The `ITERA_RUN_WALL_MS`, `ITERA_SANDBOX_MEMORY`, `ITERA_SANDBOX_CPUS` and `ITERA_SANDBOX_PIDS` variables below still override the profile. `install_egress` is declarative today: the trusted-side install runs with the worker's network, and the lockfile check of `services/evaluator` (`resolved` URLs on `registry.npmjs.org`) is what holds it to the registry for task bundles.

## User tasks (U19) — read from GitHub at the pinned commit, never stored

A user task version is a GitHub repo + branch + commit + folder (`task_versions`, Gate Q4). The worker
reads that folder through the TestMyAgent GitHub App with an installation token, for every job, into a
temp dir on the trusted side, and deletes it when the job ends (Gate Q5: no copy at rest).

- **Validation gate** — `POST /tasks/:id/versions/:v/validate` queues a `task_validations` row. The
  worker claims it (`FOR UPDATE SKIP LOCKED`, sharing the run slots, runs first), fetches the folder,
  and runs `validateTaskInSandbox` (baseline: hidden tests FAIL; solution: every case PASSES; 3
  identical repeats; every verifier run inside `verifier.timeout_sec`). One transaction then writes
  the result, the digests and `runnable` on the version, a task pack `user-<task_version_id>` / `1`
  when ready, and the task status. A folder that cannot be accepted (symlink, submodule, no
  `task.json`, above 1000 files / 5 MB) is `invalid`; GitHub or Docker failing is `error` (not judged).
- **Runs** — a run whose pack id starts with `user-` fetches the folder at the same commit, checks
  that the environment and hidden-test digests equal the ones the gate pinned, then runs the agent
  and grades exactly as for a curated task (`taskDir`). The agent workspace still holds only
  `environment/` + the public tests (`src/user-tasks.test.ts` proves no hidden-test file or byte
  reaches it).

## Configuration (env)

| Variable | Default | Use |
|---|---|---|
| `DATABASE_URL` | — | Worker: same value as the API app. TLS with the pinned pooler CA (`apps/api/certs`). |
| `ITERA_RUN_KEY_SECRET` | — | Worker and API: opens / seals the BYOK key. At least 32 characters. Optional when only platform-key runs are used. |
| `ITERA_RUNNER_OPENROUTER_KEY` | — | ITERA's platform OpenRouter key (worker only). Used for every run without a BYOK key. Kept in the secret store of the deployment. The `tma` CLI never reads it. |
| `GITHUB_APP_ID` / `GITHUB_APP_PRIVATE_KEY` | — | User tasks (U19): read the task folder through the GitHub App. Same values as the API. Without them a user-task validation ends `error` and a user-task run `infra_error`. |
| `ITERA_USER_TASKS` | on | `off` disables the validation queue on this worker. |
| `ITERA_RUN_MAX_COST_USD` | `0.50` | Hard model-cost cap of one run, enforced by the gateway. |
| `ITERA_RUNNER_CONCURRENCY` / `ITERA_RUNNER_POLL_MS` / `ITERA_RUNNER_STALE_MS` | `2` / `3000` / `900000` | Worker loop. |
| `ITERA_RUNNER_HEARTBEAT_MS` | `30000` | Interval of the `runner_heartbeats` upsert (0020). The API `GET /health` reads it as `runnerSeenAt`. A failed write or a missing table never stops the worker. |
| `ITERA_SANDBOX_IMAGE` | worker: built at boot; CLI: `itera-runner-sandbox:latest` | Image built from `sandbox/`. |
| `ITERA_MODEL_UPSTREAM` | `https://openrouter.ai` | Gateway upstream of the `openrouter` route. |
| `OPENCODE_GO_API_KEY` | — | ITERA's opencode go key (K10). Runs with an `opencode-go/<model>` agent need it; without it they end `infra_error`. Kept in the secret store of the deployment. |
| `ITERA_OPENCODE_GO_UPSTREAM` | `https://opencode.ai` | Gateway upstream of the `opencode-go` route. |
| `ITERA_RUN_WALL_MS` | `300000` | Agent wall limit when the task declares no `agent.timeout_sec`. |
| `ITERA_RUN_MAX_WALL_MS` | `900000` | Upper bound of the per-task agent wall limit (K11). |
| `ITERA_GATEWAY_429_RETRIES` | `4` | Upstream 429 retries in the run gateway (K11). |
| `ITERA_SANDBOX_MEMORY` / `ITERA_SANDBOX_CPUS` / `ITERA_SANDBOX_PIDS` | `2g` / `2` / `512` | Sandbox limits. |

## MCP sidecars (U29, ADR-11)

A task that declares `environment.tools.mcp[]` gets one sidecar per server, per run (`src/mcp-sidecar.ts`; design in `docs/architecture/mcp-sandbox.md`):

- `catalog: name@version` resolves to a **published** row of `mcp_catalog` (0013) and runs as `image@digest`. A custom `image`/`command` is refused (review flow not built).
- The sidecar joins only the run's `--internal` network (alias `mcp-<name>`), with a fresh 32-byte token, `ITERA_MCP_ALLOWED_TOOLS`, a fixed clock, read-only rootfs, state in a tmpfs, `cap-drop ALL`, and limits from the manifest capped by `ITERA_MCP_MAX_CPUS` / `ITERA_MCP_MAX_MEMORY_MB` / `ITERA_MCP_MAX_PIDS`. The seed goes in with `docker cp`.
- Readiness: `tools/list` through the token must equal the pinned snapshot, before the agent starts.
- The agent's opencode config gets one `remote` MCP entry per server and switches off the built-in tools the task does not allow (`OPENCODE_BUILTIN_TOOLS`). The server enforces `allowed_tools`; the config is a convenience.
- After the agent: `docker exec /itera/export` (final state) + `docker logs` (call log), then removal. The worker scores the state against `tests/hidden/mcp/<name>/assert.json` (`mcp_state`, weight 50; code scorers take the other 50). Only digests and counts reach the EvalLog. MCP calls are `run_actions` rows with tool `<server>_<tool>`.
- Validation gate `mcp` step (`src/mcp-gate.ts`): assertions FAIL with no calls; the replay of `solution/mcp-calls.jsonl` makes them PASS 3× with the same export sha256.
- Curated packs: the worker registers every `benchmarks/*` bundle in `task_packs` at boot (`src/curated-packs.ts`).

## `tma studio serve` — read-only trace content for the studio (C5-T11, a workaround)

The studio screens S2 (trace picker) and S3 (trace view) of web2 need trace content, and the TMA server
holds no trace text. `tma studio serve` is a small read-only HTTP service on the host that holds the
traces (plan `20261112-tma-c5-studio-area-web2`, ADR-4, Q-C5-1 = A). It is a workaround with an end:
task C5-T12 removes it when the final content path (C10) ships.

```bash
tma studio serve --allow-principal dfl:<uuid> --allow-origin https://testmyagent.com [--port 8787]
```

- **127.0.0.1 only.** There is no flag for another address. How a browser reaches it is a separate decision.
- **Read-only.** GET only; every other method answers 405. The trace index is opened read-only.
- **Login on every call.** `Authorization: Bearer <TMA web session>`. The TMA API checks the token
  (`GET /auth/me` at `TMA_API_URL`), so the host never holds the session signing key. Only the
  `--allow-principal` ids may read. A CLI session (`tma login`, it carries `sid`) is refused.
- **Routes:** `GET /v1/health` (no login, `{ok: true}`), `GET /v1/traces?limit&offset&l2_class&why&mode`
  (S2: the newest `candidates-<day>.jsonl` of trace-select, with pin status and `task_summary`, max 280
  characters per field), `GET /v1/traces/<session_id>[?agent_id=<id>]` (S3: session summary, runs with
  their steps, first failed step).
- **Sources** (flags, defaults for the fleet host): `--index` the trace index SQLite (C1-T3),
  `--select-dir` the trace-select output, `--trajectory-root` the layer-1 files. A layer-1 path is served
  only when its real path is inside the trajectory root. Fields are copied by name; an unknown source
  field is not served.
- One request at a time. Tests run on a synthetic fixture (`src/cli/studio/*.test.ts`).

**DFL OS reads (DFL-02BFF).** The serve also accepts a DFL tenant issuer session (ES256, `iss` = the
`testmyagent` issuer, at most 15 minutes) on the GET routes; the TMA API takes each one once. POST and DELETE
answer 403 `issuer_session_read_only`. List rows and the record carry `id` = `trace_id`.
`GET /v1/traces/<trace_id>/steps` gives one row per tool call (the trace of a main run holds the whole session:
main run first, then subagents by start time). `GET /v1/traces/<trace_id>/time` gives one row per category of
the run time of that run, with its part of that time as `share` (0 to 1) and as `pct` (0 to 100, kept until the
DFL OS screen definition reads `share`).

**Fixture principals (task S2S3-FIXTURE-PRINCIPAL).** A prod check (for example the CLAUDE_SMOKE login) must
see data on S2/S3 without reading a real trace. `tma studio fixture --out <dir>` writes the synthetic tree
(`src/cli/studio/fixture.ts`, no real text; task `FIXTURE-00001`, session `aaaaaaaa-0000-4000-8000-00000000000a`).
`--fixture-principal <id>` (repeatable) with `--fixture-root <dir>` lets those ids read that tree **only**:

- `sourcesFor()` in `server.ts` is the one place that picks the sources of a login, for every content route.
  A fixture principal gets the fixture tree; a real one gets the real sources; anything else is 403. Never real
  by default. A fixture principal gets no `POST /grade/dry-run` (403 `fixture_principal_refused`).
- The start is refused when one id is on both lists, when the fixture root has no marker of `tma studio
  fixture`, holds a symbolic link, or overlaps a real source. The layer-1 path guard serves a fixture trajectory
  only from inside the fixture root.
- Tests: `src/cli/studio/server.fixture.test.ts` (every route, both directions, plus the start refusals).

**`POST /grade/dry-run` (C5-T10, Q-C5-2b = A: dry run only, no network, nothing stored).** With
`--grader-root <dir>`, one grader of the library grades one posted output and the answer goes back; nothing
is stored and the temp dir is removed after each call. A code grader always runs in a new Linux user +
network + mount namespace (`unshare -rnm -- sh -c '<mount an empty tmpfs over /run>; exec unshare -U -- "$@"' ...`):
the child sees only a loopback that is down, so it has no route out, and `/run` is empty, so no resolver unix
socket (systemd-resolved `/run/systemd/resolve`, nscd, avahi, dbus) is reachable. The nested user namespace
drops privilege over the mount namespace, so the grader cannot unmount the tmpfs and reach the host `/run`.
A network namespace alone does not cut name resolution: with nsswitch `resolve`, `getaddrinfo` talks to
systemd-resolved over a unix socket (TMA-DRYRUN-DNS-EGRESS). The grader root and the temp dir must be outside
`/run`. Before the first code grader the service runs a probe inside the same sandbox once (cached): it checks
that `umount2`/`umount` of `/run` fail and no unix socket appears under `/run`, that `getaddrinfo` fails, and
that TCP and UDP to port 53 fail (also to the resolved stub 127.0.0.53). When the probe fails (not Linux, no
`unshare`, user namespaces off — for example `kernel.apparmor_restrict_unprivileged_userns=1` or systemd
`RestrictNamespaces=yes` — or name resolution still works), a dry run with a code grader answers **503
`network_sandbox_unavailable`** and runs nothing (fail closed).
A judge grader starts no child process and is not affected. `tma eval grader prove` keeps its behaviour (no
namespace) unless a caller passes `isolateNetwork: true` to `runLibraryGrader`.
