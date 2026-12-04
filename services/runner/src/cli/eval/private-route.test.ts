// Tests of the route half of the A11 private-text rule (task TMA-PRIVATE-ROUTE-GUARD, plan 20261130-improvements-week-49-b).
// The rule: a private-text call needs a model id on the A11 list AND a route on PRIVATE_TEXT_ROUTES. OpenRouter is not an
// A11 reader, and the kit sandbox sends every id that has no opencode-go/ prefix through OpenRouter.
// Mutation proof: add 'openrouter' to PRIVATE_TEXT_ROUTES -> the route table goes red; make sandboxRouteOf return
// 'opencode-go' for every id -> the sandbox table and the parity test go red; make callRoute ignore `declared` ->
// the declared-route test goes red.
import { describe, expect, it } from 'vitest';
import { modelRoute } from '../../sandbox.js';
import { callRoute, PRIVATE_TEXT_ROUTES, privateTextRouteAllowed, sandboxRouteOf, UNRESOLVED_ROUTE } from './private-route.js';

describe('privateTextRouteAllowed', () => {
  it.each(['local', 'ollama', 'anthropic', 'claude-code', 'zai', 'codex', 'opencode-go'])('allows the A11 route %s', (route) => {
    expect(privateTextRouteAllowed(route)).toBe(true);
  });

  it.each([
    'openrouter', // OpenRouter is not an A11 reader
    'minimax', // a catalog route that no A11 decision names
    UNRESOLVED_ROUTE,
    'default',
    '',
    ' anthropic',
    'Anthropic',
    'opencode-go/',
    'openrouter\nanthropic',
    'constructor',
    '__proto__',
  ])('refuses the route %j', (route) => {
    expect(privateTextRouteAllowed(route)).toBe(false);
  });

  it('refuses a value that is not a string', () => {
    for (const v of [undefined, null, 0, true, {}, ['anthropic']]) expect(privateTextRouteAllowed(v)).toBe(false);
  });

  it('the list holds no OpenRouter route', () => {
    expect(PRIVATE_TEXT_ROUTES.filter((r) => /openrouter/i.test(r))).toEqual([]);
  });
});

describe('sandboxRouteOf: the route that the kit sandbox gives an id', () => {
  it.each([
    ['opencode-go/deepseek-v4.1-flash', 'opencode-go'],
    ['opencode-go/glm-5.3', 'opencode-go'],
    // Every other id goes through OpenRouter: this is the gap that the id check could not see.
    ['anthropic/claude-sonnet-5.5', 'openrouter'],
    ['claude-opus-5-5', 'openrouter'],
    ['openrouter/anthropic/claude-sonnet-5.5', 'openrouter'],
    ['z-ai/glm-5.3', 'openrouter'],
    ['zai/glm-5.3', 'openrouter'],
    ['ollama/qwen3-coder:30b', 'openrouter'],
    ['local/qwen3-coder:30b', 'openrouter'],
    ['codex/gpt-5.6-sol', 'openrouter'],
    ['openai/gpt-4o', 'openrouter'],
    ['xopencode-go/deepseek', 'openrouter'],
    // An id that routeOfModel refuses has no route.
    ['', UNRESOLVED_ROUTE],
    ['opencode-go/', UNRESOLVED_ROUTE],
    ['opencode-go/a/b', UNRESOLVED_ROUTE],
    ['claude-sonnet-5-5[1m]', UNRESOLVED_ROUTE],
    ['anthropic/claude sonnet', UNRESOLVED_ROUTE],
    ['zai/glm-5.3\nopencode-go/x', UNRESOLVED_ROUTE],
  ])('%j -> %s', (model, route) => {
    expect(sandboxRouteOf(model)).toBe(route);
  });

  it('agrees with the route of the sandbox itself (sandbox.ts modelRoute) for every id', () => {
    const config = { upstream: 'https://openrouter.example.test', opencodeGoUpstream: 'https://go.example.test' };
    for (const model of ['opencode-go/deepseek-v4.1-flash', 'anthropic/claude-sonnet-5.5', 'openrouter/z-ai/glm-5.3', 'ollama/x', 'codex/gpt-5.6-sol', 'qwen/qwen3-coder']) {
      expect(sandboxRouteOf(model), model).toBe(modelRoute(model, config).route);
    }
  });

  it('no route that the sandbox gives to an id outside opencode-go may read private text', () => {
    for (const model of ['anthropic/claude-sonnet-5.5', 'zai/glm-5.3', 'ollama/x', 'codex/gpt-5.6-sol']) expect(privateTextRouteAllowed(sandboxRouteOf(model)), model).toBe(false);
    expect(privateTextRouteAllowed(sandboxRouteOf('opencode-go/deepseek-v4.1-flash'))).toBe(true);
  });
});

describe('callRoute', () => {
  it('the route that the caller declares wins over the route of the id', () => {
    expect(callRoute('anthropic/claude-sonnet-5.5', 'claude-code')).toBe('claude-code');
    expect(callRoute('opencode-go/deepseek-v4.1-flash', 'openrouter')).toBe('openrouter');
  });

  it('without a declared route the route is the one of the sandbox', () => {
    expect(callRoute('anthropic/claude-sonnet-5.5')).toBe('openrouter');
    expect(callRoute('opencode-go/deepseek-v4.1-flash')).toBe('opencode-go');
  });

  it('an empty declared route is a declared route (it is refused later), not a missing one', () => {
    expect(callRoute('opencode-go/deepseek-v4.1-flash', '')).toBe('');
    expect(privateTextRouteAllowed(callRoute('opencode-go/deepseek-v4.1-flash', ''))).toBe(false);
  });
});
