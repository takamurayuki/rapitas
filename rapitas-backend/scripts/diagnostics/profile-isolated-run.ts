/**
 * profile-isolated-run
 *
 * One foreground command that starts an isolated copy of the backend (temp
 * cwd outside git, temp SQLite, temp data dir, non-live port), waits for it to
 * be ready and idle, records its 10-second CPU, calls GET /cpu-profile with
 * and without the operator header, and waits for the child to end itself.
 * Never kills anything. Usage:
 *
 *   bun run diagnose:cpu-profile -- [--port 3917] [--ttl 180] [--sse] [--out result.json]
 */
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  DEFAULT_ISOLATED_PORT,
  assertProfileFromChild,
  assertUsablePort,
  buildIsolatedEnv,
  judgeRun,
  parseCpuLine,
  waitFor,
  type RunObservation,
} from './isolated-env';
import { buildIsolatedResult } from './isolated-result';

const SETTLE_MS = 30_000;
const MIN_IDLE_CPU_SAMPLES = 3;
const PROFILE_SECONDS = 25;
/** A 10s CPU line arrives every ~10s; 3 of them should never take 60s. */
const CPU_SAMPLE_WAIT_MS = 60_000;

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function portIsFree(port: number): Promise<boolean> {
  return new Promise((done) => {
    const srv = createServer();
    srv.once('error', () => done(false));
    srv.listen(port, '127.0.0.1', () => srv.close(() => done(true)));
  });
}

async function isInsideGit(dir: string): Promise<boolean> {
  const proc = Bun.spawn(['git', '-C', dir, 'rev-parse', '--is-inside-work-tree'], {
    stdout: 'ignore',
    stderr: 'ignore',
  });
  return (await proc.exited) === 0;
}

const port = Number(arg('port') ?? DEFAULT_ISOLATED_PORT);
const ttlSeconds = Number(arg('ttl') ?? 180);
const withSse = process.argv.includes('--sse');
assertUsablePort(port);
if (!(await portIsFree(port))) throw new Error(`port ${port} is in use; refusing to start`);

const tempRoot = (await mkdtemp(join(tmpdir(), 'rapitas-cpuprof-'))).replace(/\\/g, '/');
// NOTE: The default result lives in its own mkdtemp directory, not at a predictable name directly
// under the shared temp dir (CodeQL js/insecure-temporary-file). It must not be inside tempRoot,
// which is removed once the child exits.
const outPath = resolve(
  arg('out') ?? join(await mkdtemp(join(tmpdir(), 'rapitas-cpuprof-result-')), 'result.json'),
);
const childCwd = `${tempRoot}/rapitas-backend`;
for (const d of [childCwd, `${tempRoot}/data`, `${tempRoot}/home`, `${tempRoot}/tmp`])
  await mkdir(d, { recursive: true });
if (await isInsideGit(childCwd))
  throw new Error(`${childCwd} is inside a git checkout; refusing to start`);

const cpu: Array<{ atMs: number; phase: string; percentOfOneCore: number }> = [];
let phase = 'boot';
const t0 = performance.now();
const childScript = resolve(import.meta.dir, 'isolated-backend-child.ts');
const child = Bun.spawn([process.execPath, childScript, '--ttl', String(ttlSeconds)], {
  cwd: childCwd,
  env: buildIsolatedEnv({
    parentEnv: process.env,
    tempRoot,
    port,
    execDir: dirname(process.execPath),
  }),
  stdout: 'pipe',
  stderr: 'pipe',
});
console.log(
  `[runner] child pid=${child.pid} port=${port} tempRoot=${tempRoot} ttl=${ttlSeconds}s sse=${withSse}`,
);

const logLines: string[] = [];
async function pump(stream: ReadableStream<Uint8Array>) {
  const decoder = new TextDecoder();
  let buf = '';
  for await (const chunk of stream) {
    buf += decoder.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).replace(/\r$/, '');
      buf = buf.slice(nl + 1);
      logLines.push(line);
      const sample = parseCpuLine(line);
      if (sample) {
        cpu.push({
          atMs: Math.round(performance.now() - t0),
          phase,
          percentOfOneCore: sample.percentOfOneCore,
        });
        console.log(`[runner] ${phase} cpu10s=${sample.percentOfOneCore}%`);
      }
    }
  }
}
const pumps = Promise.all([pump(child.stdout), pump(child.stderr)]);

const base = `http://127.0.0.1:${port}`;
const result: Record<string, unknown> = {
  childPid: child.pid,
  port,
  tempRoot,
  ttlSeconds,
  withSse,
};
let childAlive = true;
void child.exited.then(() => {
  childAlive = false;
});
/** Each HTTP call is bounded so a hung child cannot hold the runner (profile is 25s). */
const HTTP_TIMEOUT_MS = (PROFILE_SECONDS + 15) * 1000;
const get = (path: string, headers: Record<string, string> = {}) =>
  fetch(`${base}${path}`, { headers, signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });

/** Wait or throw with the reason, so a child that ended at its TTL ends the run. */
async function waitOrThrow(
  label: string,
  cond: () => boolean | Promise<boolean>,
  timeoutMs: number,
) {
  const outcome = await waitFor(cond, { timeoutMs, isChildAlive: () => childAlive });
  if (outcome !== 'ok') throw new Error(`${label}: ${outcome} (phase=${phase})`);
}

let earlyFailure: string | null = null;
let operatorStatus: number | null = null;
let refusals: RunObservation['refusals'] = null;
try {
  await waitOrThrow(
    'waiting for ready:true',
    async () => {
      const health = (await (await get('/health')).json()) as { ready?: boolean };
      if (health.ready === true) result.healthAtReady = health;
      return health.ready === true;
    },
    120_000,
  );
  result.readyAfterMs = Math.round(performance.now() - t0);
  if (!existsSync(`${tempRoot}/data/rapitas.db`))
    throw new Error('temp SQLite file was not created');

  phase = 'settle';
  const settleEnd = performance.now() + SETTLE_MS;
  await waitOrThrow('settling', () => performance.now() >= settleEnd, SETTLE_MS + 5_000);
  phase = 'idle';
  const idleStart = cpu.length;
  await waitOrThrow(
    'idle CPU samples',
    () => cpu.length - idleStart >= MIN_IDLE_CPU_SAMPLES,
    CPU_SAMPLE_WAIT_MS,
  );

  let sse: AbortController | null = null;
  if (withSse) {
    sse = new AbortController();
    const res = await fetch(`${base}/events/stream`, { signal: sse.signal });
    void res.body?.pipeTo(new WritableStream()).catch(() => undefined);
    phase = 'idle+sse';
    const sseStart = cpu.length;
    await waitOrThrow(
      'idle+sse CPU samples',
      () => cpu.length - sseStart >= MIN_IDLE_CPU_SAMPLES,
      CPU_SAMPLE_WAIT_MS,
    );
  }

  phase = withSse ? 'profiling+sse' : 'profiling';
  const opRes = await get(`/cpu-profile?seconds=${PROFILE_SECONDS}`, {
    'X-Rapitas-Source': 'operator',
  });
  operatorStatus = opRes.status;
  const opBody = await opRes.json();
  result.operator = { status: opRes.status, body: opBody };
  assertProfileFromChild(opBody, child.pid);
  const noHeader = await get(`/cpu-profile?seconds=${PROFILE_SECONDS}`);
  const uiHeader = await get(`/cpu-profile?seconds=${PROFILE_SECONDS}`, {
    'X-Rapitas-Source': 'ui',
  });
  const tooLong = await get('/cpu-profile?seconds=26', { 'X-Rapitas-Source': 'operator' });
  refusals = { noHeader: noHeader.status, ui: uiHeader.status, seconds26: tooLong.status };
  result.refusals = refusals;
  sse?.abort();
  phase = 'after';
} catch (err) {
  earlyFailure = err instanceof Error ? err.message : String(err);
  console.error(`[runner] FAILED: ${earlyFailure}`);
}

console.log('[runner] waiting for the child to end itself (TTL)');
const exitCode = await Promise.race([
  child.exited,
  sleep((ttlSeconds + 60) * 1000).then(() => null),
]);
await Promise.race([pumps, sleep(5000)]);
result.childExitCode = exitCode;
result.cpu = cpu;
result.portFreeAfterExit = exitCode === null ? false : await portIsFree(port);
result.logTail = logLines.slice(-40);
// Evidence that nothing reached git/gh: with the trimmed PATH those spawns should fail.
result.spawnRelatedLines = logLines
  .filter((l) => /ratchet|ENOENT|\bgit\b|\bgh\b/i.test(l))
  .slice(0, 40);
const failures = judgeRun({
  earlyFailure,
  operatorStatus,
  refusals,
  childExitCode: exitCode,
  portFreeAfterExit: result.portFreeAfterExit as boolean,
});
result.failures = failures;
result.ok = failures.length === 0;
// NOTE: Only the allow-listed rebuild is written; child responses and stdout never reach disk as-is.
await writeFile(outPath, JSON.stringify(buildIsolatedResult(result), null, 2), 'utf8');
console.log(`[runner] result written to ${outPath}`);
if (exitCode === null) {
  console.error(`[runner] child pid=${child.pid} did not exit; temp root kept at ${tempRoot}`);
} else {
  await rm(tempRoot, { recursive: true, force: true }).catch((e) =>
    console.error(`[runner] could not remove ${tempRoot}: ${String(e)}`),
  );
}
for (const f of failures) console.error(`[runner] FAIL ${f}`);
process.exit(failures.length === 0 ? 0 : 1);
