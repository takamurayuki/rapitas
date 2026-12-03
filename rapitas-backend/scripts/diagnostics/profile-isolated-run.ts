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
  parseCpuLine,
} from './isolated-env';

const SETTLE_MS = 30_000;
const MIN_IDLE_CPU_SAMPLES = 3;
const PROFILE_SECONDS = 25;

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
const outPath = resolve(arg('out') ?? join(tmpdir(), `rapitas-cpuprof-result-${Date.now()}.json`));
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
let failure: string | null = null;
try {
  let ready = false;
  for (let i = 0; i < 120 && !ready; i++) {
    await sleep(1000);
    try {
      const health = (await (await fetch(`${base}/health`)).json()) as {
        ready?: boolean;
        activeExecutions?: number;
      };
      ready = health.ready === true;
      if (ready) result.healthAtReady = health;
    } catch {
      /* not listening yet */
    }
  }
  if (!ready) throw new Error('backend did not report ready:true within 120s');
  result.readyAfterMs = Math.round(performance.now() - t0);
  if (!existsSync(`${tempRoot}/data/rapitas.db`))
    throw new Error('temp SQLite file was not created');

  phase = 'settle';
  await sleep(SETTLE_MS);
  phase = 'idle';
  const idleStart = cpu.length;
  while (cpu.length - idleStart < MIN_IDLE_CPU_SAMPLES) await sleep(1000);

  let sse: AbortController | null = null;
  if (withSse) {
    sse = new AbortController();
    const res = await fetch(`${base}/events/stream`, { signal: sse.signal });
    void res.body?.pipeTo(new WritableStream()).catch(() => undefined);
    phase = 'idle+sse';
    const sseStart = cpu.length;
    while (cpu.length - sseStart < MIN_IDLE_CPU_SAMPLES) await sleep(1000);
  }

  phase = withSse ? 'profiling+sse' : 'profiling';
  const opRes = await fetch(`${base}/cpu-profile?seconds=${PROFILE_SECONDS}`, {
    headers: { 'X-Rapitas-Source': 'operator' },
  });
  const opBody = await opRes.json();
  result.operator = { status: opRes.status, body: opBody };
  assertProfileFromChild(opBody, child.pid);
  const noHeader = await fetch(`${base}/cpu-profile?seconds=${PROFILE_SECONDS}`);
  const uiHeader = await fetch(`${base}/cpu-profile?seconds=${PROFILE_SECONDS}`, {
    headers: { 'X-Rapitas-Source': 'ui' },
  });
  const tooLong = await fetch(`${base}/cpu-profile?seconds=26`, {
    headers: { 'X-Rapitas-Source': 'operator' },
  });
  result.refusals = { noHeader: noHeader.status, ui: uiHeader.status, seconds26: tooLong.status };
  sse?.abort();
  phase = 'after';
} catch (err) {
  failure = err instanceof Error ? err.message : String(err);
  console.error(`[runner] FAILED: ${failure}`);
}

console.log('[runner] waiting for the child to end itself (TTL)');
const exitCode = await Promise.race([
  child.exited,
  sleep((ttlSeconds + 60) * 1000).then(() => null),
]);
await Promise.race([pumps, sleep(5000)]);
result.childExitCode = exitCode;
result.cpu = cpu;
result.portFreeAfterExit = await portIsFree(port);
result.failure = failure;
result.logTail = logLines.slice(-40);
// Evidence that nothing reached git/gh: with the trimmed PATH those spawns should fail.
result.spawnRelatedLines = logLines
  .filter((l) => /ratchet|ENOENT|\bgit\b|\bgh\b/i.test(l))
  .slice(0, 40);
await writeFile(outPath, JSON.stringify(result, null, 2), 'utf8');
console.log(`[runner] result written to ${outPath}`);
if (exitCode === null) {
  console.error(`[runner] child pid=${child.pid} did not exit; temp root kept at ${tempRoot}`);
} else {
  await rm(tempRoot, { recursive: true, force: true }).catch((e) =>
    console.error(`[runner] could not remove ${tempRoot}: ${String(e)}`),
  );
}
process.exit(failure || exitCode === null ? 1 : 0);
