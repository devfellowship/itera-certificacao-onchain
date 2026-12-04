// Tests of the default run path of `tma route nightly` (plan 20261112-tma-c8-routing-from-evals, T6) for the A11
// executor-model check (plan 20261112-tma-c7-model-comparison-per-use-case, TMA-EXECUTOR-MODEL-A11): the golden
// cases are private, so a route whose model is off the reader list runs nothing and counts no run as not uploaded.
// Mutation proof: remove the assertExecutorModelAllowed call in defaultRunGolden -> the first tests go red; drop the
// route check in executor-model.ts -> the route test goes red.
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Route } from '@itera/contracts';
import { afterAll, describe, expect, it } from 'vitest';
import { defaultRunGolden, type RunGoldenInput } from './nightly-run.js';

const made: string[] = [];
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

function input(modelId: string, over: Partial<RunGoldenInput> = {}): RunGoldenInput {
  const dir = mkdtempSync(join(tmpdir(), 'tma-nightly-run-'));
  made.push(dir);
  return {
    route: { id: 'aaaaaaaa-0000-4000-8000-000000000001', model_id: modelId } as unknown as Route,
    // A case file that does not exist: a listed model would fail to build it, an unlisted one never gets that far.
    cases: [{ case_key: 'golden-a', file: join(dir, 'missing-case.json') }] as unknown as RunGoldenInput['cases'],
    repeat: 3,
    routeDir: join(dir, 'route'),
    agentDir: join(dir, 'agent'),
    agentId: 'agent-1',
    base: 'https://tma.example.test',
    token: 'test-token-not-real',
    env: {},
    log: () => {},
    ...over,
  };
}

describe('defaultRunGolden: the A11 executor-model check', () => {
  it('a route whose model is off the reader list runs nothing: one error, no folder, no run counted as not uploaded', async () => {
    const i = input('openai/gpt-4o');
    const r = await defaultRunGolden(i);
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]).toMatch(/^executor_model_not_allowed_for_private_text: openai\/gpt-4o is not on the A11 reader list/);
    expect(r.runs).toEqual([]);
    expect(r.unuploadedRuns).toBe(0);
    expect(r.uploadFailed).toBe(false);
    expect(existsSync(i.routeDir)).toBe(false);
  });

  it('a listed model whose sandbox route is OpenRouter is refused by route: one error, no folder, no run counted as not uploaded', async () => {
    const i = input('anthropic/claude-sonnet-5.5');
    const r = await defaultRunGolden(i);
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]).toMatch(/^executor_route_not_allowed_for_private_text: anthropic\/claude-sonnet-5.5/);
    expect(r.runs).toEqual([]);
    expect(r.unuploadedRuns).toBe(0);
    expect(r.uploadFailed).toBe(false);
    expect(existsSync(i.routeDir)).toBe(false);
  });

  it('a route whose model is listed goes on to the cases (here the case file is missing, so the case is an error that ran nothing)', async () => {
    for (const model of ['opencode-go/deepseek-v4.1-flash']) {
      const i = input(model);
      const r = await defaultRunGolden(i);
      expect(r.errors, model).toHaveLength(1);
      expect(r.errors[0], model).toMatch(/^golden-a: /);
      expect(r.errors[0], model).not.toMatch(/executor_model_not_allowed/);
      expect(existsSync(i.routeDir), model).toBe(true);
    }
  });
});
