// Tests of the A11 executor-model helper (plan 20261112-tma-c7-model-comparison-per-use-case, TMA-EXECUTOR-MODEL-A11).
// The list is ADR-1 of 20261112-dfl-os-eval-cases-from-real-tasks: Q1 = B (fleet Claude, local), Q 9d3a68ce = A (z.ai),
// Q 7c570836 = A (Codex), Q e7cf56b1 = A (OpenCode Go). Anything else is refused: the list fails closed.
// Mutation proof: make privateTextExecutorAllowed return true -> the refused table goes red;
// drop the Codex or the z.ai branch -> the allowed table goes red.
import { describe, expect, it } from 'vitest';
import { CliError } from '../env.js';
import { assertExecutorModelAllowed, privateTextExecutorAllowed } from './executor-model.js';
import { PRIVATE_TEXT_JUDGE_MODELS } from './judge.js';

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
    expect(privateTextExecutorAllowed(model)).toBe(true);
    expect(() => assertExecutorModelAllowed(model)).not.toThrow();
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
    expect(privateTextExecutorAllowed(model)).toBe(false);
    expect(() => assertExecutorModelAllowed(model)).toThrow(CliError);
    expect(() => assertExecutorModelAllowed(model)).toThrow(/^executor_model_not_allowed_for_private_text: /);
  });

  it('every judge model of A11 Q1 = B may also be an executor', () => {
    for (const m of PRIVATE_TEXT_JUDGE_MODELS) expect(privateTextExecutorAllowed(m), m).toBe(true);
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
