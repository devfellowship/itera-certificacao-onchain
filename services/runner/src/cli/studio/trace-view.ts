// The two child rows of one trace for the DFL OS record page (plan 20261227-tma-backoffice-improvements, DFL-02BFF):
// GET /v1/traces/:trace_id/steps (one row per tool call) and GET /v1/traces/:trace_id/time (one row per category).
//
// The step label, the target and the time categories are the ones of the TestMyAgent S3 page: apps/web2/src/studio/
// traces.ts (stepLabel, commandSummary, spanKind, buildProfile). This service is their server copy for the OS;
// the web2 code goes when the page goes.
import { getTrace, getTraceById, NotFound, resolveTraceId, type StudioSources } from './content.js';

type Trace = ReturnType<typeof getTrace>;
type Run = Trace['runs'][number];
type Span = Run['spans'][number];

/** The fixed intent list of session-trajectory st_parse.py, INTENT_LIST_VERSION 2, with its plain words. */
const CATEGORY_LABEL: Record<string, string> = {
  'pr-read': 'PR read',
  'pr-write/merge': 'PR write/merge',
  'ci-read': 'CI read',
  'ci-watch/poll': 'CI watch/poll',
  'git-read': 'git read',
  'git-write': 'git write',
  'build/test': 'build/test',
  deploy: 'deploy',
  'credential-fetch': 'credential fetch',
  'plan-mcp': 'plan MCP',
  'skill-run': 'skill run',
  'mcp-read': 'MCP read',
  'mcp-write': 'MCP write',
  'file-read': 'file read',
  'file-edit': 'file edit',
  search: 'search',
  'web-research': 'web research',
  'ops-inspect': 'ops inspect',
  'ops-change': 'ops change',
  'spawn-subagent': 'spawn subagent',
  'message-agent': 'message agent',
  'reply-human': 'reply to human',
  'wait/sleep': 'wait/sleep',
  'browser-check': 'browser check',
  'github-api': 'GitHub API',
  'media-generate': 'media generate',
  other: 'other',
};

function intentLabel(intent: string | null): string {
  if (!intent || intent === 'needs-model') return 'unlabeled';
  return CATEGORY_LABEL[intent] ?? 'other';
}

const SHELL_TOOLS = new Set(['Bash', 'shell', 'local_shell', 'exec_command', 'bash']);
const LEAD_SKIP = /^(cd|export|set|source|\.|pushd|popd|unset|true|:|[A-Za-z_][A-Za-z0-9_]*=\S*)$/;

/** The first command of a raw shell line that is not a `cd` / `export` / assignment prefix: "gh pr list". */
function firstCommand(preview: string): string | null {
  for (const part of preview.split(/\s*(?:&&|\|\||;|\n|\|)\s*/)) {
    const words = part.trim().split(/\s+/).filter(Boolean);
    if (!words.length || LEAD_SKIP.test(words[0]!)) continue;
    const head = words.slice(0, ['git', 'gh', 'npm', 'npx'].includes(words[0]!) ? 3 : 1);
    return head.filter((w) => !w.startsWith('-')).join(' ');
  }
  return null;
}

/** A shell step: its commands without arguments, then the repo it ran in. */
function commandSummary(s: Span): string | null {
  let cmd = s.shape
    ? s.shape
        .replace(/<skill:([A-Za-z0-9_.-]+)>\/?/g, (_m, k: string) => `${k}/`)
        .replace(/\/\s/g, ' ')
        .replace(/\/$/, '')
        .replace(/\s*2>&1/g, '')
        .replace(/\s*<(inline|args)>/g, '')
        .replace(/<(file|repo)>/g, '$1')
        .split(' + ')
        .filter((c) => c.trim() && c.trim() !== 'null')
        .join(' + ')
        .trim()
    : s.preview
      ? firstCommand(s.preview)
      : null;
  if (cmd === '') cmd = null;
  const where = s.target_kind === 'repo' && s.target ? s.target.slice(s.target.lastIndexOf('/') + 1) || s.target : null;
  return [cmd, where].filter(Boolean).join(' · ') || null;
}

/** `mcp__<server>__<tool>` as "mcp: <server>-<tool>"; any other tool name as given. */
function toolLabel(name: string | null): string | null {
  if (!name) return null;
  const m = /^mcp__(.+?)__(.+)$/.exec(name);
  return m ? `mcp: ${m[1]}-${m[2]}` : name;
}

/** The label of a step (a shell call shows its intent category, else the tool) and its target. */
function stepText(s: Span): { step: string | null; target: string | null } {
  if (SHELL_TOOLS.has(s.tool ?? '')) return { step: intentLabel(s.intent), target: commandSummary(s) };
  return { step: toolLabel(s.tool), target: s.target ?? ([s.shape, s.intent].filter(Boolean).join(' / ') || null) };
}

/**
 * The runs of one trace in display order. A subagent trace is its own run. The trace of a MAIN run holds the whole
 * session: the main run first, then the subagents by start time.
 */
function runsOfSteps(src: StudioSources, id: string): Run[] {
  const { sessionId, agentId } = resolveTraceId(src, id);
  if (agentId !== null) return getTraceById(src, id).runs;
  const { runs } = getTrace(src, sessionId);
  if (!runs.some((r) => r.agent_id === null && r.is_subagent !== true)) throw new NotFound('main_run_not_in_trajectory');
  const isMain = (r: Run) => (r.agent_id === null ? 0 : 1);
  return [...runs].sort((a, b) => isMain(a) - isMain(b) || (a.started_at ?? '').localeCompare(b.started_at ?? ''));
}

/** GET /v1/traces/:trace_id/steps — one row per tool call. Exactly one row has first_failure when a call failed. */
export function traceSteps(src: StudioSources, id: string) {
  const calls = runsOfSteps(src, id).flatMap((r) => r.spans.map((span) => ({ run: r.agent_id ?? 'main', span })));
  // The first failed call in time order (the rule of the record's first_failure).
  let first = -1;
  calls.forEach((c, i) => {
    if (c.span.ok === false && (first < 0 || (c.span.ts ?? '').localeCompare(calls[first]!.span.ts ?? '') < 0)) first = i;
  });
  const rows = calls.map(({ run, span }, i) => ({
    id: `${id}-${i}`,
    trace_id: id,
    run,
    seq: span.seq,
    ...stepText(span),
    duration_ms: span.dur_ms,
    ok: span.ok,
    first_failure: i === first,
    tool: span.tool,
    intent: span.intent,
    target_kind: span.target_kind,
    ts: span.ts,
    preview: span.preview,
  }));
  return { trace_id: id, total: rows.length, rows };
}

type Kind = 'read' | 'search' | 'write' | 'test' | 'tool' | 'other' | 'between';

const KIND_LABEL: Record<Kind, string> = {
  read: 'Read',
  search: 'Search',
  write: 'Edit',
  test: 'Tests',
  tool: 'Tool calls (MCP, agents)',
  other: 'Other calls (shell)',
  between: 'Between calls',
};

const READ_TOOLS = new Set(['read', 'glob', 'ls', 'notebookread']);
const SEARCH_TOOLS = new Set(['grep', 'websearch', 'webfetch', 'toolsearch']);
const WRITE_TOOLS = new Set(['edit', 'write', 'multiedit', 'notebookedit', 'applypatch', 'apply_patch']);

function spanKind(s: Span): Kind {
  const tool = (s.tool ?? '').toLowerCase();
  const intent = (s.intent ?? '').toLowerCase();
  const family = (s.family ?? '').toLowerCase();
  if (/test/.test(intent)) return 'test';
  if (tool.startsWith('mcp') || family === 'mcp' || tool === 'task' || tool === 'agent') return 'tool';
  if (READ_TOOLS.has(tool) || /read/.test(intent)) return 'read';
  if (SEARCH_TOOLS.has(tool) || /search/.test(intent)) return 'search';
  if (WRITE_TOOLS.has(tool) || /edit|write/.test(intent)) return 'write';
  return 'other';
}

/**
 * GET /v1/traces/:trace_id/time — where the wall time of the trace's own run went, the longest first. Tool time comes
 * from the call durations; "Between calls" is the wall time that no call explains. `share` is the part of the run time
 * from 0 to 1, for the DFL OS percent cell. `pct` is the same value from 0 to 100: it stays because the live screen
 * definition reads it until that definition is changed after the deploy.
 */
export function traceTime(src: StudioSources, id: string) {
  const trace = getTraceById(src, id);
  const by = new Map<Kind, { calls: number; ms: number }>();
  for (const r of trace.runs)
    for (const s of r.spans) {
      const kind = spanKind(s);
      const cur = by.get(kind) ?? { calls: 0, ms: 0 };
      by.set(kind, { calls: cur.calls + 1, ms: cur.ms + (s.dur_ms ?? 0) });
    }
  const toolMs = [...by.values()].reduce((a, v) => a + v.ms, 0);
  const wallS = trace.summary?.duration_s ?? null;
  const wallMs = wallS !== null && wallS > 0 ? wallS * 1000 : 0;
  if (wallMs > toolMs) by.set('between', { calls: 0, ms: wallMs - toolMs });
  const base = Math.max(wallMs, toolMs);
  const rows = [...by]
    .map(([kind, v]) => {
      // Whole percents of the run; a category with time shows at least 1.
      const pct = base > 0 && v.ms > 0 ? Math.max(1, Math.round((v.ms / base) * 100)) : 0;
      return {
        id: kind,
        trace_id: id,
        category: KIND_LABEL[kind],
        calls: v.calls,
        duration_ms: v.ms,
        pct,
        share: pct / 100,
      };
    })
    .sort((a, b) => b.duration_ms - a.duration_ms || a.category.localeCompare(b.category));
  return { trace_id: id, total: rows.length, rows };
}
