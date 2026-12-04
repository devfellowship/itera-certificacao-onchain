// Tests of the A11 executor-model helper (plan 20261112-tma-c7-model-comparison-per-use-case, TMA-EXECUTOR-MODEL-A11).
// The list is ADR-1 of 20261112-dfl-os-eval-cases-from-real-tasks: Q1 = B (fleet Claude, local), Q 9d3a68ce = A (z.ai),
// Q 7c570836 = A (Codex), Q e7cf56b1 = A (OpenCode Go). Anything else is refused: the list fails closed.
// The route half (TMA-PRIVATE-ROUTE-GUARD): the id and the route that carries the call must both be A11 readers.
// Mutation proof: make privateTextExecutorModelAllowed return true -> the refused table goes red;
// drop the Codex or the z.ai branch -> the allowed table goes red; make privateTextRouteAllowed always true or drop
// the route check -> the route tests go red.
import { describe, expect, it } from 'vitest';
import { CliError } from '../env.js';
import { assertExecutorModelAllowed, privateTextExecutorAllowed, privateTextExecutorModelAllowed } from './executor-model.js';
import { PRIVATE_TEXT_JUDGE_MODELS } from './judge.js';
import { PRIVATE_TEXT_ROUTES } from './private-route.js';

describe('privateTextExecutorAllowed', () => {
  it.each([
    // Q1 = B: the fleet Claude models, in the catalog form and in the forms that a harness writes
    'anthropic/claude-opus-5.5',
    'anthropic/claude-sonnet-5.5',
    'anthropic/claude-haiku-5.5',
    'anthropic/claude-fable-5.2',
    'claude-opus-5-5',
    'claude-sonnet-5-5[1m]',
    'anthropic/claude-haiku-5-5-20261101',
    // Q1 = B: a local model on the owner's own host
    'ollama/qwen3-coder:30b',
    'local/qwen3-coder:30b',
    // Q 9d3a68ce = A: z.ai GLM models
    'zai/glm-5.3',
    'zai/glm-5.3-flash',
    'zai-coding-plan/glm-5.3',
    'z-ai/glm-5.3',
    'glm-5.3',
    // Q 7c570836 = A: Codex
    'codex/gpt-5.6-sol',
    // Q e7cf56b1 = A: OpenCode Go
    'opencode-go/deepseek-v4.1-flash',
    'opencode-go/glm-5.3',
  ])('allows %s', (model) => {
    expect(privateTextExecutorModelAllowed(model)).toBe(true);
    expect(() => assertExecutorModelAllowed(model, { route: 'anthropic' })).not.toThrow();
  });

  it.each([
    'openai/gpt-4o',
    'openai/gpt-5.6-sol', // the OpenAI id outside the Codex harness: the route is unknown, so it is refused
    'codex/gpt-5.6', // only the model that Q 7c570836 names
    'anthropic/claude-sonnet-4.5', // a Claude model that is not on the fleet list
    'google/gemini-3-pro',
    'deepseek/deepseek-v4.1-flash', // the same model through OpenRouter is a third party outside the list
    'openrouter/anthropic/claude-sonnet-5.5', // a route prefix that sends the text to OpenRouter
    'openrouter/z-ai/glm-5.3',
    'zai/gemini-3', // the z.ai prefix does not make any model a GLM model
    'zai/glm-5.3/../x',
    'xzai/glm-5.3',
    'Z-AI/glm-5.3',
    'ollama/', // no model name
    'localhost/qwen',
    'opencode-go/',
    'opencode-go/a/b',
    'opencode-gox/deepseek',
    '',
    'zai/glm-5.3\nopenai/gpt-4o',
  ])('refuses %j', (model) => {
    expect(privateTextExecutorModelAllowed(model)).toBe(false);
    expect(() => assertExecutorModelAllowed(model, { route: 'anthropic' })).toThrow(CliError);
    expect(() => assertExecutorModelAllowed(model, { route: 'anthropic' })).toThrow(/^executor_model_not_allowed_for_private_text: /);
  });

  it('every judge model of A11 Q1 = B may also be an executor', () => {
    for (const m of PRIVATE_TEXT_JUDGE_MODELS) expect(privateTextExecutorModelAllowed(m), m).toBe(true);
  });
});

describe('assertExecutorModelAllowed', () => {
  it('the refusal names the model, the A11 ADR and the Q ids of the list, and says that nothing ran', () => {
    let message = '';
    try {
      assertExecutorModelAllowed('openai/gpt-4o');
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/openai\/gpt-4o is not on the A11 reader list/);
    expect(message).toMatch(/ADR-1 of 20261112-dfl-os-eval-cases-from-real-tasks/);
    for (const q of ['9d3a68ce', '7c570836', 'e7cf56b1']) expect(message, q).toContain(q);
    expect(message).toMatch(/No model was called and nothing was written/);
    expect(message).toMatch(/--public-set/);
  });

  it('a very long model id is cut in the message', () => {
    let message = '';
    try {
      assertExecutorModelAllowed(`openai/${'x'.repeat(500)}`);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/^executor_model_not_allowed_for_private_text: /);
    expect(message).not.toContain('x'.repeat(100));
  });

  it('publicSet lifts the check for any model; publicSet false and undefined do not', () => {
    expect(() => assertExecutorModelAllowed('openai/gpt-4o', { publicSet: true })).not.toThrow();
    expect(() => assertExecutorModelAllowed('openai/gpt-4o', { publicSet: false })).toThrow(CliError);
    expect(() => assertExecutorModelAllowed('openai/gpt-4o', {})).toThrow(CliError);
  });
});

describe('the route of the call', () => {
  it('an Anthropic id routed through OpenRouter is refused', () => {
    expect(privateTextExecutorAllowed('anthropic/claude-sonnet-5.5', 'openrouter')).toBe(false);
    expect(() => assertExecutorModelAllowed('anthropic/claude-sonnet-5.5', { route: 'openrouter' })).toThrow(/^executor_route_not_allowed_for_private_text: /);
  });

  it('the same id with no route is refused too: the sandbox route is OpenRouter', () => {
    expect(privateTextExecutorAllowed('anthropic/claude-sonnet-5.5')).toBe(false);
    let message = '';
    try {
      assertExecutorModelAllowed('anthropic/claude-sonnet-5.5');
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/^executor_route_not_allowed_for_private_text: /);
    expect(message).toContain('openrouter');
  });

  it('the same id routed direct passes', () => {
    for (const route of ['anthropic', 'claude-code']) {
      expect(privateTextExecutorAllowed('anthropic/claude-sonnet-5.5', route), route).toBe(true);
      expect(() => assertExecutorModelAllowed('anthropic/claude-sonnet-5.5', { route }), route).not.toThrow();
    }
  });

  it('an opencode-go/ id passes with no route and with the opencode-go route', () => {
    expect(privateTextExecutorAllowed('opencode-go/deepseek-v4.1-flash')).toBe(true);
    expect(() => assertExecutorModelAllowed('opencode-go/deepseek-v4.1-flash')).not.toThrow();
    expect(privateTextExecutorAllowed('opencode-go/deepseek-v4.1-flash', 'opencode-go')).toBe(true);
    expect(() => assertExecutorModelAllowed('opencode-go/deepseek-v4.1-flash', { route: 'opencode-go' })).not.toThrow();
  });

  it('a declared route wins over the id', () => {
    expect(privateTextExecutorAllowed('opencode-go/deepseek-v4.1-flash', 'openrouter')).toBe(false);
    expect(() => assertExecutorModelAllowed('opencode-go/deepseek-v4.1-flash', { route: 'openrouter' })).toThrow(/^executor_route_not_allowed_for_private_text: /);
  });

  it('in the sandbox only opencode-go ids pass; a declared route of the id passes', () => {
    const listed: Array<[string, string]> = [
      ['zai/glm-5.3', 'zai'],
      ['ollama/qwen3-coder:30b', 'ollama'],
      ['local/qwen3-coder:30b', 'local'],
      ['codex/gpt-5.6-sol', 'codex'],
      ['z-ai/glm-5.3', 'zai'],
      ['claude-opus-5-5', 'claude-code'],
    ];
    for (const [model, route] of listed) {
      expect(privateTextExecutorAllowed(model), model).toBe(false);
      expect(() => assertExecutorModelAllowed(model), model).toThrow(/^executor_route_not_allowed_for_private_text: /);
      expect(privateTextExecutorAllowed(model, route), model).toBe(true);
      expect(() => assertExecutorModelAllowed(model, { route }), model).not.toThrow();
    }
  });

  it('an unlisted route is refused', () => {
    for (const route of ['', 'minimax', 'unresolved', 'Anthropic', 'openrouter']) {
      expect(privateTextExecutorAllowed('opencode-go/deepseek-v4.1-flash', route), route).toBe(false);
      expect(() => assertExecutorModelAllowed('opencode-go/deepseek-v4.1-flash', { route }), route).toThrow(/^executor_route_not_allowed_for_private_text: /);
    }
  });

  it('the id check comes first', () => {
    let message = '';
    try {
      assertExecutorModelAllowed('openai/gpt-4o', { route: 'anthropic' });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/^executor_model_not_allowed_for_private_text: openai\/gpt-4o is not on the A11 reader list/);
  });

  it('an id that the sandbox cannot route is refused as unresolved, and passes with a declared route', () => {
    expect(privateTextExecutorAllowed('claude-sonnet-5-5[1m]')).toBe(false);
    let message = '';
    try {
      assertExecutorModelAllowed('claude-sonnet-5-5[1m]');
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/^executor_route_not_allowed_for_private_text: /);
    expect(message).toContain('unresolved');
    expect(privateTextExecutorAllowed('claude-sonnet-5-5[1m]', 'claude-code')).toBe(true);
    expect(() => assertExecutorModelAllowed('claude-sonnet-5-5[1m]', { route: 'claude-code' })).not.toThrow();
  });

  it('publicSet lifts the route check too', () => {
    expect(() => assertExecutorModelAllowed('anthropic/claude-sonnet-5.5', { publicSet: true, route: 'openrouter' })).not.toThrow();
  });

  it('the refusal message lists the allowed routes and says that nothing ran', () => {
    let message = '';
    try {
      assertExecutorModelAllowed('anthropic/claude-sonnet-5.5', { route: 'openrouter' });
    } catch (e) {
      message = (e as Error).message;
    }
    for (const route of PRIVATE_TEXT_ROUTES) expect(message, route).toContain(route);
    expect(message).toMatch(/No model was called and nothing was written/);
  });
});
