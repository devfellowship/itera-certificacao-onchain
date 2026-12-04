// The route half of the A11 private-text rule (task TMA-PRIVATE-ROUTE-GUARD, plan 20261130-improvements-week-49-b).
//
// executor-model.ts and judge.ts check the model ID against the A11 reader list. The id is not where the text goes: the
// route is. In the kit sandbox an id without the `opencode-go/` prefix is sent through OpenRouter (model-route.ts
// routeOfModel), and OpenRouter is not an A11 reader. So `anthropic/claude-sonnet-5.5` passed the id check while its text
// went to OpenRouter. A private-text call is now allowed only when BOTH hold: the model id is on the reader list, and the
// route that carries the call is on PRIVATE_TEXT_ROUTES. The route is decided here, not from the id string.
//
// Where the route comes from:
//   - A call that runs in the kit sandbox (`tma eval run`, `tma route nightly`): sandboxRouteOf, which asks routeOfModel,
//     the function that picks the upstream of a run. This file holds no copy of its prefix rule.
//   - A call that a driver runs outside the kit (`tma eval campaign charge --route <route>`), and a judge call
//     (judge-runner.ts judgeProviderRoute): the caller names the route. The kit cannot see outside itself, so the name is
//     the caller's statement; an unknown, empty or unlisted route is refused (fail closed).
import { routeOfModel } from '../../model-route.js';

/**
 * The routes whose endpoint may read private case text (A11, the Q ids of executor-model.ts):
 *   - `local` and `ollama`: a model on the owner's own host or node (Q1 `e29ccdf2` = B). `local` also names a command that
 *     runs on this host (the judge provider `local`).
 *   - `anthropic` and `claude-code`: Anthropic direct, the fleet Claude models (Q1 = B). `claude-code` is the route key of
 *     the model catalog; `anthropic` is a direct API call.
 *   - `zai`: the z.ai API (Q `9d3a68ce` = A).
 *   - `codex`: the Codex CLI (Q `7c570836` = A).
 *   - `opencode-go`: OpenCode Go (Q `e7cf56b1` = A).
 * `openrouter` is not here: OpenRouter is not an A11 reader. A route is added by a PR that cites the decision of Tainan.
 */
export const PRIVATE_TEXT_ROUTES: readonly string[] = ['local', 'ollama', 'anthropic', 'claude-code', 'zai', 'codex', 'opencode-go'];

/** What sandboxRouteOf answers for an id that the sandbox cannot route. It is not on PRIVATE_TEXT_ROUTES. */
export const UNRESOLVED_ROUTE = 'unresolved';

/** True when `route` is a route that may read private case text. Anything else, also a non-string, is false. */
export function privateTextRouteAllowed(route: unknown): boolean {
  return typeof route === 'string' && PRIVATE_TEXT_ROUTES.includes(route);
}

/**
 * The route that the kit sandbox gives `model`: `opencode-go` for an `opencode-go/<model>` id, `openrouter` for every other
 * id. It is the route of routeOfModel (the function that sandbox.ts modelRoute and the worker call), so the guard and the
 * sandbox cannot disagree. An id that routeOfModel refuses is UNRESOLVED_ROUTE.
 */
export function sandboxRouteOf(model: string): string {
  try {
    return routeOfModel(model, { openrouterUpstream: '', opencodeGoUpstream: '' }).route;
  } catch {
    return UNRESOLVED_ROUTE;
  }
}

/** The route that carries a call: the route the caller declares, else the route of the kit sandbox. */
export function callRoute(model: string, declared?: string): string {
  return declared ?? sandboxRouteOf(model);
}

/** The route in a refusal message: cut, one line. */
export function routeLabel(route: string): string {
  return JSON.stringify(route.slice(0, 40));
}
