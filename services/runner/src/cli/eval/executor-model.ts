// The executor-model check of the eval kit (plan 20261112-tma-c7-model-comparison-per-use-case, task
// TMA-EXECUTOR-MODEL-A11, Verification row 9; Tainan TG 33870 = A on Q 855d60b7).
//
// judge.ts checks the JUDGE model against the A11 reader list. Nothing checked the model that RUNS a case (the
// executor): on 2026-11-17 Codex runs read private case text before Q 7c570836 = A allowed Codex. This module
// closes that gap. It is called BEFORE a private case reaches an executor model, in two places:
//   - `tma eval run` with an agent variant (runs.ts runVariant), and
//   - the campaign charge (campaign.ts chargeCampaign): a driver that runs a model outside the kit charges first.
// A model that is not on the list is refused with a CliError: no model call, no key read, no run folder, no
// ledger line. The case set is private by default, as in judge.ts; `--public-set` lifts the rule for a set that
// is public. The check reads the model id AND the route that carries the call (private-route.ts).
import { CliError } from '../env.js';
import { PRIVATE_TEXT_JUDGE_MODELS, PRIVATE_TEXT_LOCAL_ROUTE } from './judge.js';
import { callRoute, PRIVATE_TEXT_ROUTES, privateTextRouteAllowed, routeLabel } from './private-route.js';
import { catalogModelId } from './upload.js';

/**
 * The A11 reader list for an executor: ADR-1 of plan 20261112-dfl-os-eval-cases-from-real-tasks, in the order
 * of its decisions. A model is added by a PR that cites the decision of Tainan that allows it.
 *   - Q1 `e29ccdf2` = B (2026-11-12): the fleet Claude models (PRIVATE_TEXT_JUDGE_MODELS of judge.ts) and the
 *     local routes ollama/ and local/ (PRIVATE_TEXT_LOCAL_ROUTE of judge.ts).
 *   - Q `9d3a68ce` = A (2026-11-13): z.ai counts as a fleet model, the GLM models. The catalog id is z-ai/glm-*;
 *     the kit and the drivers also write zai/glm-* and zai-coding-plan/glm-*.
 *   - Q `7c570836` = A (Tainan TG 31707, 2026-11-17): Codex, OpenAI gpt-5.6-sol through `codex exec` on this VPS.
 *   - Q `e7cf56b1` = A (2026-11-23): OpenCode Go joins the reader list (z.ai is retired; Go replaces it).
 */
export const PRIVATE_TEXT_EXECUTOR_CODEX_MODELS: readonly string[] = ['codex/gpt-5.6-sol'];
export const PRIVATE_TEXT_EXECUTOR_ZAI_ROUTE = /^(?:z-ai|zai|zai-coding-plan)\/glm-[0-9][a-z0-9.-]*$/;
export const PRIVATE_TEXT_EXECUTOR_GO_ROUTE = /^opencode-go\/[a-z0-9][a-z0-9._-]*$/;

/** True when the model id is on the A11 reader list as an executor (A11 ADR-1). */
export function privateTextExecutorModelAllowed(model: string): boolean {
  const id = catalogModelId(model);
  return (
    PRIVATE_TEXT_JUDGE_MODELS.includes(id) ||
    PRIVATE_TEXT_LOCAL_ROUTE.test(id) ||
    PRIVATE_TEXT_EXECUTOR_ZAI_ROUTE.test(id) ||
    PRIVATE_TEXT_EXECUTOR_CODEX_MODELS.includes(id) ||
    PRIVATE_TEXT_EXECUTOR_GO_ROUTE.test(id)
  );
}

/** True when the model id is on the A11 reader list AND the route that carries the call may read private text. */
export function privateTextExecutorAllowed(model: string, route?: string): boolean {
  return privateTextExecutorModelAllowed(model) && privateTextRouteAllowed(callRoute(model, route));
}

/**
 * Refuses an executor model that is not on the A11 reader list, or whose route is not an A11 reader.
 * `publicSet` (--public-set) says the case set is public, so any model may read it. Call it before any model
 * call, key read, folder or ledger write. `route` is the route that the caller declares (campaign charge);
 * without it the route is the one of the kit sandbox.
 */
export function assertExecutorModelAllowed(model: string, o: { publicSet?: boolean; route?: string } = {}): void {
  if (o.publicSet === true) return;
  if (!privateTextExecutorModelAllowed(model)) {
    throw new CliError(
      `executor_model_not_allowed_for_private_text: ${catalogModelId(model).slice(0, 80)} is not on the A11 reader list ` +
        '(ADR-1 of 20261112-dfl-os-eval-cases-from-real-tasks: a fleet Claude model, a local ollama/ or local/ model, a z.ai GLM model (Q 9d3a68ce), ' +
        'codex/gpt-5.6-sol (Q 7c570836) or an opencode-go/ model (Q e7cf56b1)). No model was called and nothing was written. ' +
        'Use --public-set only when the case set is public.',
    );
  }
  const resolved = callRoute(model, o.route);
  if (!privateTextRouteAllowed(resolved)) {
    throw new CliError(
      `executor_route_not_allowed_for_private_text: ${catalogModelId(model).slice(0, 80)} would go through the route ${routeLabel(resolved)}, which is not an A11 reader. ` +
        `OpenRouter is not one: the kit sandbox sends every id without an opencode-go/ prefix through OpenRouter. ` +
        `Allowed routes: ${PRIVATE_TEXT_ROUTES.join(', ')}. A driver that runs the model outside the kit names its route with --route. ` +
        `No model was called and nothing was written. Use --public-set only when the case set is public.`,
    );
  }
}
