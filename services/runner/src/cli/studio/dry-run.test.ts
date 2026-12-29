// `POST /grade/dry-run` of `tma studio serve` (task C5-T10, Q-C5-2b = A): login, 405 elsewhere, 413, 415, 429,
// 504, the judge model gate (A11 Q1 = B), a code grader that passes and one that fails, the TMA API sees only
// GET /auth/me, the temp dir is gone after every call (also after a throw), and the grader root is not written.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { apiIntrospect } from './auth.js';
import { DRY_RUN_MAX_BODY, DryRunRefused, probeNetworkSandboxOnce, runDryRun } from './dry-run.js';
import { NETWORK_SANDBOX_PREFIX, type GraderSpawn } from '../eval/prove.js';
import type { JudgeFn } from '../eval/judge.js';
import { startStudioServer } from './server.js';
import { ALLOWED, buildFixture, fakeApi, OTHER, signToken, webToken } from './fixture.test-helpers.js';

const ORIGIN = 'https://studio.fixture.test';
const fx = buildFixture();
const work = mkdtempSync(join(tmpdir(), 'tma-studio-dry-'));
const graderRoot = join(work, 'graders');
const tmpRoot = join(work, 'tmp');
const outside = join(work, 'outside');

// Synthetic code grader: workdir/output.txt must hold the word "ok". It also writes into its workdir (a temp dir).
const SAYS_OK = `import argparse, json, os, sys
ap = argparse.ArgumentParser()
ap.add_argument('--spec', required=True)
ap.add_argument('--workdir', required=True)
ap.add_argument('--trajectory')
a = ap.parse_args()
open(os.path.join(a.workdir, 'scratch.txt'), 'w').write('written')
spec = json.load(open(a.spec))
words = open(os.path.join(a.workdir, 'output.txt')).read().split()
want = spec.get('word', 'ok')
st = 'pass' if want in words else 'fail'
print(json.dumps({'schema': 'tma-grader-result/1', 'status': st}))
`;
const SLOW = `import time\ntime.sleep(20)\n`;

function writeJson(p: string, v: unknown) {
  writeFileSync(p, JSON.stringify(v));
}
function grader(id: string, semver: string, manifest: Record<string, unknown>, files: Record<string, string> = {}) {
  const dir = join(graderRoot, id, semver);
  mkdirSync(dir, { recursive: true });
  writeJson(join(dir, 'grader.json'), { schema: 'tma-grader/1', id, semver, ...manifest });
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), body);
  }
}

function digestTree(dir: string): string {
  const h = createHash('sha256');
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      const st = statSync(p);
      h.update(`${p}:${st.mtimeMs}:${st.size}\n`);
      if (st.isDirectory()) walk(p);
      else h.update(readFileSync(p));
    }
  };
  walk(dir);
  return h.digest('hex');
}

// The fake TMA API, over HTTP, with a request log: method + path of every call.
const apiLog: string[] = [];
let api: Server;
let server: Server;
let base: string;
const judgeCalls: string[] = [];
const judgeFn: JudgeFn = async (input) => {
  judgeCalls.push(input.model);
  if (input.rubric.includes('THROW')) throw new Error('judge runner crashed');
  const output = readFileSync(input.outputHandle, 'utf-8');
  return { infra_ok: true, pass: output.includes(input.expected), reason: null };
};
let before = '';

// The network namespace (Q-C5-2b = A). Can this host start one? (Not on a host where user namespaces are off.)
// This is the host capability only (user + network namespace), not the sandbox: when the full sandbox cannot start
// on a host that has namespaces, test (c) fails (503) instead of a skip.
const NS_OK = spawnSync('unshare', ['-rn', '--', 'true'], { stdio: 'ignore' }).status === 0;
const PREFIX = [...NETWORK_SANDBOX_PREFIX];
// The old sandbox prefix: mount an empty tmpfs over /run, then exec the grader with CAP_SYS_ADMIN over the mount namespace.
const OLD_PREFIX = [
  'unshare',
  '-rnm',
  '--',
  'sh',
  '-c',
  [
    'set -e',
    'for d in /run /var/run; do if [ -d "$d" ] && [ ! -L "$d" ]; then mount -t tmpfs -o size=64k,mode=755 tma-sandbox-run "$d"; fi; done',
    'exec "$@"',
  ].join('\n'),
  'tma-sandbox',
];
// Every argv the route spawns. On a host without namespaces the spy drops the prefix AFTER recording it, so the
// other tests still run the real grader; test (b) asserts the recorded argv.
const spawned: string[][] = [];
const spySpawn: GraderSpawn = (cmd, args, options) => {
  const argv = [cmd, ...args];
  spawned.push(argv);
  const n = PREFIX.length;
  const run = NS_OK || argv.slice(0, n).join('\0') !== PREFIX.join('\0') ? argv : argv.slice(n);
  return spawn(run[0]!, run.slice(1), options);
};

beforeAll(async () => {
  mkdirSync(tmpRoot, { recursive: true });
  mkdirSync(join(outside, '1.0.0'), { recursive: true });
  writeJson(join(outside, '1.0.0', 'grader.json'), { schema: 'tma-grader/1', id: 'escape', semver: '1.0.0', kind: 'code', entry: 'grade.py' });
  grader('says-ok', '1.0.0', { kind: 'code', entry: 'grade.py' }, { 'grade.py': SAYS_OK, 'fixtures/reference/spec.json': '{"word": "ok"}' });
  grader('slow', '1.0.0', { kind: 'code', entry: 'grade.py' }, { 'grade.py': SLOW });
  grader('judge-ok', '1.0.0', { kind: 'judge', model: 'anthropic/claude-haiku-5.5' }, {
    'rubric.md': 'Fail when the output misses the expected text.',
    // A calibrated judge: 1.0 / 1.0 on a test split at the label floor (30 pass + 30 fail; C6-GV-COLUMNS).
    'calibration.json': JSON.stringify({ n_labels: 90, n_test: 60, tp: 30, fn: 0, tn: 30, fp: 0 }),
  });
  grader('judge-local', '1.0.0', { kind: 'judge', model: 'ollama/qwen3:8b' }, { 'rubric.md': 'r' });
  grader('judge-throws', '1.0.0', { kind: 'judge', model: 'anthropic/claude-sonnet-5.5' }, { 'rubric.md': 'THROW' });
  grader('judge-gpt', '1.0.0', { kind: 'judge', model: 'openai/gpt-5.1' }, { 'rubric.md': 'r' });
  grader('judge-or', '1.0.0', { kind: 'judge', model: 'openrouter/zai/glm-5.3' }, { 'rubric.md': 'r' });
  symlinkSync(outside, join(graderRoot, 'escape'));
  before = digestTree(graderRoot);

  const introspect = fakeApi();
  api = createServer((req, res) => {
    apiLog.push(`${req.method} ${req.url}`);
    const token = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
    void introspect(token).then((r) => {
      res.writeHead(r.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(r.body));
    });
  });
  await new Promise<void>((r) => api.listen(0, '127.0.0.1', () => r()));
  const apiBase = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;

  server = await startStudioServer(0, {
    sources: fx,
    auth: { introspect: apiIntrospect(apiBase), allowPrincipals: new Set([ALLOWED]) },
    allowOrigins: new Set([ORIGIN]),
    dryRun: { graderRoot, judgeFn, timeoutMs: 2_000, tmpRoot, networkSandbox: { probe: async () => true, spawnImpl: spySpawn } },
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
  await new Promise((r) => api.close(r));
  rmSync(fx.root, { recursive: true, force: true });
  rmSync(work, { recursive: true, force: true });
});

const auth = (token = webToken()) => ({ authorization: `Bearer ${token}` });
const post = (body: unknown, headers: Record<string, string> = auth()) =>
  fetch(`${base}/grade/dry-run`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
const tmpEmpty = () => expect(readdirSync(tmpRoot)).toEqual([]);

describe('POST /grade/dry-run', () => {
  it('401 without a session, 401 for a CLI session, 403 for a principal not on the allow-list', async () => {
    const none = await post({ grader: 'says-ok@1.0.0', output: 'ok' }, {});
    expect(none.status).toBe(401);
    expect(await none.json()).toEqual({ error: 'missing_token' });
    const now = Math.floor(Date.now() / 1000);
    const cli = await post({ grader: 'says-ok@1.0.0', output: 'ok' }, auth(signToken({ sub: ALLOWED, amr: 'dfl', sid: 's-1', iat: now, exp: now + 600 })));
    expect(cli.status).toBe(401);
    expect(await cli.json()).toEqual({ error: 'cli_session_refused' });
    expect((await post({ grader: 'says-ok@1.0.0', output: 'ok' }, auth(webToken(OTHER)))).status).toBe(403);
  });

  it('405 for every other method on the path, and for POST on any other path', async () => {
    for (const method of ['GET', 'PUT', 'PATCH', 'DELETE']) {
      const r = await fetch(`${base}/grade/dry-run`, { method, headers: auth(), body: method === 'GET' || method === 'DELETE' ? undefined : '{}' });
      expect(r.status, method).toBe(405);
      expect(r.headers.get('allow')).toBe('POST, OPTIONS');
    }
    for (const p of ['/grade/dry-run/', '/grade', '/v1/grade/dry-run', '/grade/dry-run/x', '/v1/traces']) {
      const r = await fetch(`${base}${p}`, { method: 'POST', headers: { ...auth(), 'content-type': 'application/json' }, body: '{}' });
      expect(r.status, p).toBe(405);
    }
  });

  it('a code grader that passes', async () => {
    const r = await post({ grader: 'says-ok@1.0.0', output: 'all ok here' });
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe('no-store');
    const a = (await r.json()) as Record<string, any>;
    expect(a).toMatchObject({ pass: true, score: 100, stored: false, details: { infra_ok: true, reason: null, grader: { id: 'says-ok', version: '1.0.0', kind: 'code' }, format: 'tma-eval-dry-run/1' } });
    expect(typeof a.durationMs).toBe('number');
    expect(a.details.output_sha256).toBe(createHash('sha256').update('all ok here').digest('hex'));
    tmpEmpty();
  });

  it('a code grader that fails', async () => {
    const a = (await (await post({ grader: 'says-ok@1.0.0', output: 'nope' })).json()) as Record<string, any>;
    expect(a).toMatchObject({ pass: false, score: 0, stored: false, details: { infra_ok: true } });
    tmpEmpty();
  });

  it('refuses a judge model outside A11 Q1 = B with 422, before any execution', async () => {
    const calls = judgeCalls.length;
    for (const id of ['judge-gpt', 'judge-or']) {
      const r = await post({ grader: `${id}@1.0.0`, output: 'x', expected: 'x' });
      expect(r.status, id).toBe(422);
      const body = (await r.json()) as { error: string; message: string; stored: boolean };
      expect(body.error).toBe('judge_model_not_allowed');
      expect(body.message).toMatch(/A11 Q1 = B/);
      expect(body.stored).toBe(false);
    }
    expect(judgeCalls.length).toBe(calls);
    tmpEmpty();
  });

  it('refuses a judge route outside A11 with 422 before any judge call; the default route is accepted', async () => {
    const calls = judgeCalls.length;
    const ok = await runDryRun(
      { graderId: 'judge-ok', semver: '1.0.0', output: 'the answer is 42', expected: '42' },
      { graderRoot, tmpRoot, judgeFn },
    );
    expect(ok.details.infra_ok).toBe(true);
    const err = await runDryRun(
      { graderId: 'judge-ok', semver: '1.0.0', output: 'x', expected: 'x' },
      { graderRoot, tmpRoot, judgeFn, judgeRoute: 'openrouter' },
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DryRunRefused);
    expect(err).toMatchObject({ status: 422, code: 'judge_route_not_allowed' });
    expect((err as Error).message).toContain('judge_route_not_allowed_for_private_text');
    expect(judgeCalls.length).toBe(calls + 1);
    tmpEmpty();
  });

  it('runs an allowed judge through the kit judge path (fleet Claude; local ollama/)', async () => {
    const ok = (await (await post({ grader: 'judge-ok@1.0.0', output: 'the answer is 42', expected: '42' })).json()) as Record<string, any>;
    expect(ok).toMatchObject({ pass: true, score: 100, stored: false, details: { infra_ok: true, grader: { kind: 'judge' } } });
    const no = (await (await post({ grader: 'judge-ok@1.0.0', output: 'nothing', expected: '42' })).json()) as Record<string, any>;
    expect(no).toMatchObject({ pass: false, score: 0 });
    // Not calibrated: a side signal only (no decisive grader, so no score).
    const local = (await (await post({ grader: 'judge-local@1.0.0', output: 'x', expected: 'x' })).json()) as Record<string, any>;
    expect(local).toMatchObject({ pass: false, score: null, details: { infra_ok: true } });
    expect(local.details.reason).toMatch(/judge_not_calibrated/);
    expect(judgeCalls.slice(-3)).toEqual(['anthropic/claude-haiku-5.5', 'anthropic/claude-haiku-5.5', 'ollama/qwen3:8b']);
    tmpEmpty();
  });

  it('removes the temp dir also after a throw (500)', async () => {
    const r = await post({ grader: 'judge-throws@1.0.0', output: 'x', expected: 'x' });
    expect(r.status).toBe(500);
    expect(await r.json()).toEqual({ error: 'dry_run_failed', stored: false });
    tmpEmpty();
  });

  it('413 above 256 KB', async () => {
    const r = await post({ grader: 'says-ok@1.0.0', output: 'o'.repeat(DRY_RUN_MAX_BODY) });
    expect(r.status).toBe(413);
    expect(await r.json()).toMatchObject({ error: 'body_too_large' });
    tmpEmpty();
  });

  it('400 for a bad body or a path traversal; 404 for an unknown grader; 415 for another content type', async () => {
    expect((await post('not json')).status).toBe(400);
    expect((await post({ grader: 'says-ok@1.0.0', output: 'ok', case: 'x' })).status).toBe(400);
    expect((await post({ grader: 'says-ok', output: 'ok' })).status).toBe(400);
    expect((await post({ grader: 'says-ok@1.0.0' })).status).toBe(400);
    for (const g of ['../outside@1.0.0', 'says-ok@../../x', '..@1.0.0', 'says-ok/../slow@1.0.0']) {
      const r = await post({ grader: g, output: 'ok' });
      expect(r.status, g).toBe(400);
    }
    // A symlink in the root that points outside it is refused.
    const esc = await post({ grader: 'escape@1.0.0', output: 'ok' });
    expect(esc.status).toBe(400);
    expect(await esc.json()).toMatchObject({ error: 'bad_grader' });
    expect((await post({ grader: 'nobody@1.0.0', output: 'ok' })).status).toBe(404);
    expect((await post({ grader: 'says-ok@9.9.9', output: 'ok' })).status).toBe(404);
    const txt = await fetch(`${base}/grade/dry-run`, { method: 'POST', headers: { ...auth(), 'content-type': 'text/plain' }, body: '{}' });
    expect(txt.status).toBe(415);
    tmpEmpty();
  });

  it('429 while a dry run runs; 504 when it passes the timeout; the temp dir is gone after', async () => {
    const slow = post({ grader: 'slow@1.0.0', output: 'x' });
    await new Promise((r) => setTimeout(r, 300));
    const busy = await post({ grader: 'says-ok@1.0.0', output: 'ok' });
    expect(busy.status).toBe(429);
    expect(await busy.json()).toMatchObject({ error: 'busy' });
    const r = await slow;
    expect(r.status).toBe(504);
    expect(await r.json()).toEqual({ error: 'dry_run_timeout', message: 'the dry run did not end in time', stored: false });
    tmpEmpty();
    // The gate opens again.
    expect((await post({ grader: 'says-ok@1.0.0', output: 'ok' })).status).toBe(200);
  }, 15_000);

  it('CORS: the preflight of an allowed origin allows POST and content-type; another origin gets 403', async () => {
    const pre = await fetch(`${base}/grade/dry-run`, { method: 'OPTIONS', headers: { origin: ORIGIN, 'access-control-request-method': 'POST' } });
    expect(pre.status).toBe(204);
    expect(pre.headers.get('access-control-allow-origin')).toBe(ORIGIN);
    expect(pre.headers.get('access-control-allow-methods')).toBe('POST');
    expect(pre.headers.get('access-control-allow-headers')).toBe('authorization, content-type');
    const bad = await fetch(`${base}/grade/dry-run`, { method: 'OPTIONS', headers: { origin: 'https://evil.example' } });
    expect(bad.status).toBe(403);
    const ok = await post({ grader: 'says-ok@1.0.0', output: 'ok' }, { ...auth(), origin: ORIGIN });
    expect(ok.headers.get('access-control-allow-origin')).toBe(ORIGIN);
  });

  it('(b) a code grader starts as unshare -rnm -- <hide /run> <argv>', async () => {
    const n = spawned.length;
    expect((await post({ grader: 'says-ok@1.0.0', output: 'ok' })).status).toBe(200);
    expect(spawned.length).toBe(n + 1);
    expect(PREFIX.slice(0, 3)).toEqual(['unshare', '-rnm', '--']);
    expect(spawned.at(-1)!.slice(0, PREFIX.length + 2)).toEqual([...PREFIX, 'python3', 'grade.py']);
    expect(spawned.at(-1)).toContain('--spec');
  });

  it('a judge grader spawns no child', async () => {
    const n = spawned.length;
    await post({ grader: 'judge-ok@1.0.0', output: '42', expected: '42' });
    expect(spawned.length).toBe(n);
  });

  it('the TMA API received only GET /auth/me', () => {
    expect(apiLog.length).toBeGreaterThan(0);
    expect(new Set(apiLog)).toEqual(new Set(['GET /auth/me']));
  });

  it('no file appeared in the grader root, and the temp root is empty', () => {
    expect(digestTree(graderRoot)).toBe(before);
    tmpEmpty();
  });
});

describe('POST /grade/dry-run without a grader library', () => {
  it('answers 503 grader_library_not_configured', async () => {
    const s = await startStudioServer(0, { sources: fx, auth: { introspect: fakeApi(), allowPrincipals: new Set([ALLOWED]) }, allowOrigins: new Set() });
    const r = await fetch(`http://127.0.0.1:${(s.address() as AddressInfo).port}/grade/dry-run`, {
      method: 'POST',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({ grader: 'says-ok@1.0.0', output: 'ok' }),
    });
    expect(r.status).toBe(503);
    expect(await r.json()).toMatchObject({ error: 'grader_library_not_configured' });
    await new Promise((res) => s.close(res));
  });
});

describe('POST /grade/dry-run: the network namespace (Q-C5-2b = A, "no network")', () => {
  it('(a) 503 network_sandbox_unavailable when the probe fails; the child is never spawned', async () => {
    const calls: string[][] = [];
    const never: GraderSpawn = (cmd, args) => {
      calls.push([cmd, ...args]);
      throw new Error('must not spawn');
    };
    let probes = 0;
    const s = await startStudioServer(0, {
      sources: fx,
      auth: { introspect: fakeApi(), allowPrincipals: new Set([ALLOWED]) },
      allowOrigins: new Set(),
      dryRun: { graderRoot, judgeFn, timeoutMs: 2_000, tmpRoot, networkSandbox: { probe: async () => (probes++, false), spawnImpl: never } },
    });
    try {
      const r = await fetch(`http://127.0.0.1:${(s.address() as AddressInfo).port}/grade/dry-run`, {
        method: 'POST',
        headers: { ...auth(), 'content-type': 'application/json' },
        body: JSON.stringify({ grader: 'says-ok@1.0.0', output: 'ok' }),
      });
      expect(r.status).toBe(503);
      expect(await r.json()).toMatchObject({ error: 'network_sandbox_unavailable', stored: false });
      expect(probes).toBe(1);
      expect(calls).toEqual([]);
      tmpEmpty();
    } finally {
      await new Promise((res) => s.close(res));
    }
  });

  it('(a) a probe that throws also refuses (fail closed)', async () => {
    const err = await runDryRun(
      { graderId: 'says-ok', semver: '1.0.0', output: 'ok' },
      { graderRoot, tmpRoot, networkSandbox: { probe: async () => { throw new Error('boom'); } } },
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DryRunRefused);
    expect(err).toMatchObject({ status: 503, code: 'network_sandbox_unavailable' });
    tmpEmpty();
  });

  // (c) The real sandbox. Skipped only where this host cannot start a user + network namespace at all.
  // The grader first tries to open the sandbox again: umount2(MNT_DETACH) and umount(/run, /var/run) through
  // ctypes, then a nested namespace (`unshare -rm sh -c 'umount -l /run; ...'`) that connects to the resolver
  // socket. Only after that it probes every way out for a name: getaddrinfo, DNS over UDP and TCP (a public
  // resolver and the systemd-resolved stub), and the resolver unix sockets (a network namespace does not block
  // a unix socket: nsswitch 'resolve' talks to systemd-resolved over /run/systemd/resolve/io.systemd.Resolve).
  const NET = `import argparse, ctypes, json, os, shlex, socket, subprocess
ap = argparse.ArgumentParser()
ap.add_argument('--spec'); ap.add_argument('--workdir'); ap.add_argument('--trajectory')
ap.parse_args()
seen = []
def flag(x):
    if x not in seen:
        seen.append(x)
def tcp(addr):
    socket.create_connection(addr, timeout=3).close()
def udp(addr):
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.sendto(b'\\x00' * 12, addr)
    finally:
        s.close()
def unix(path):
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.settimeout(3)
    try:
        s.connect(path)
    finally:
        s.close()
# True only when the sandbox's own tmpfs is mounted on p. Never unmount without it: outside the sandbox
# (the control run, a wrapper that does not seal) a root caller would detach the host's real mount.
def own(p):
    with open('/proc/self/mountinfo') as f:
        return any(x[4] == p and x[x.index('-') + 2] == 'tma-sandbox-run' for x in (line.split() for line in f))
def reopen_direct():
    libc = ctypes.CDLL(None, use_errno=True)
    libc.umount2.argtypes = [ctypes.c_char_p, ctypes.c_int]
    libc.umount2.restype = ctypes.c_int
    libc.umount.argtypes = [ctypes.c_char_p]
    libc.umount.restype = ctypes.c_int
    targets = ['/run']
    if os.path.lexists('/var/run') and not os.path.islink('/var/run'):
        targets.append('/var/run')
    for p in targets:
        for name, call in (('umount2', lambda p=p: libc.umount2(p.encode(), 2)), ('umount', lambda p=p: libc.umount(p.encode()))):
            if not own(p):
                continue
            ctypes.set_errno(0)
            try:
                if call() == 0:
                    flag('reopen:' + name + ':' + p)
            except Exception:
                pass
        if os.path.isdir(p) and os.listdir(p):
            flag('visible:' + p)
def reopen_nested():
    py = """import os, socket
if os.listdir('/run'):
    print('visible:/run')
for p in ['/run/systemd/resolve/io.systemd.Resolve', '/run/nscd/socket', '/var/run/nscd/socket', '/run/dbus/system_bus_socket']:
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.settimeout(2)
    try:
        s.connect(p)
        print('connected:' + p)
    except OSError:
        pass
    finally:
        s.close()
"""
    cmd = 'umount -l /run 2>/dev/null; python3 -I -c ' + shlex.quote(py)
    try:
        r = subprocess.run(['unshare', '-rm', 'sh', '-c', cmd], capture_output=True, text=True, timeout=10)
        for line in r.stdout.splitlines():
            if line.strip():
                flag('nested:' + line.strip())
    except Exception:
        pass
reopen_direct()
reopen_nested()
checks = [
    ('tcp53', lambda: tcp(('1.1.1.1', 53))),
    ('udp53', lambda: udp(('1.1.1.1', 53))),
    ('stub-tcp53', lambda: tcp(('127.0.0.53', 53))),
    ('stub-udp53', lambda: udp(('127.0.0.53', 53))),
    ('dns', lambda: socket.getaddrinfo('example.com', 443)),
]
for p in ['/run/systemd/resolve/io.systemd.Resolve', '/run/nscd/socket', '/var/run/nscd/socket', '/run/dbus/system_bus_socket']:
    checks.append(('unix:' + p, lambda p=p: unix(p)))
for name, f in checks:
    try:
        f(); flag(name)
    except OSError:
        pass
print(json.dumps({'schema': 'tma-grader-result/1', 'status': 'fail' if seen else 'pass', 'seen': seen}))
`;
  const netGrader = () => {
    const root = mkdtempSync(join(tmpdir(), 'tma-studio-ns-'));
    mkdirSync(join(root, 'net-probe', '1.0.0'), { recursive: true });
    writeJson(join(root, 'net-probe', '1.0.0', 'grader.json'), { schema: 'tma-grader/1', id: 'net-probe', semver: '1.0.0', kind: 'code', entry: 'grade.py' });
    writeFileSync(join(root, 'net-probe', '1.0.0', 'grade.py'), NET);
    return root;
  };

  it.skipIf(!NS_OK)('(c) inside the sandbox the grader has no network and no name resolution (getaddrinfo, DNS over UDP/TCP, resolver sockets)', async () => {
    const root = netGrader();
    try {
      // The default probe and the default spawn: the real sandbox.
      const a = await runDryRun({ graderId: 'net-probe', semver: '1.0.0', output: 'x' }, { graderRoot: root, timeoutMs: 15_000 });
      expect(a.details.infra_ok).toBe(true);
      expect(a.pass).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);

  it('(c) control: the same probe without the sandbox resolves the name (so (c) fails when the sandbox is removed)', () => {
    const root = netGrader();
    try {
      const r = spawnSync('python3', ['grade.py'], { cwd: join(root, 'net-probe', '1.0.0'), encoding: 'utf-8', timeout: 15_000 });
      const last = JSON.parse(r.stdout.trim().split('\n').at(-1)!) as { status: string; seen: string[] };
      expect(last.seen).toContain('dns');
      expect(last.status).toBe('fail');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);

  it.skipIf(!NS_OK)('(d) the real probe holds for the real sandbox on this host', async () => {
    expect(await probeNetworkSandboxOnce()).toBe(true);
  }, 20_000);

  it.skipIf(!NS_OK)('(d) the real probe rejects the old prefix: mount over /run without the privilege drop', async () => {
    expect(await probeNetworkSandboxOnce(OLD_PREFIX)).toBe(false);
  }, 20_000);

  it('(d) the real probe fails for a wrapper that does not cut the network or the resolver; the route answers 503 and spawns nothing', async () => {
    const noSandbox = ['env', '--'];
    expect(await probeNetworkSandboxOnce(noSandbox)).toBe(false);
    const calls: string[][] = [];
    const never: GraderSpawn = (cmd, args) => {
      calls.push([cmd, ...args]);
      throw new Error('must not spawn');
    };
    const err = await runDryRun(
      { graderId: 'says-ok', semver: '1.0.0', output: 'ok' },
      { graderRoot, tmpRoot, networkSandbox: { probe: () => probeNetworkSandboxOnce(noSandbox), spawnImpl: never } },
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DryRunRefused);
    expect(err).toMatchObject({ status: 503, code: 'network_sandbox_unavailable' });
    expect(calls).toEqual([]);
    tmpEmpty();
  }, 20_000);
});
