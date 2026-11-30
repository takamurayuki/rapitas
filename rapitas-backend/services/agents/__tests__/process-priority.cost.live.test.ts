/**
 * process-priority.cost.live.test
 *
 * Measurement, not an assertion of speed: 20 sequential launches of `ver >nul`
 * (relayed: it redirects) and of `ver` (the simple `start` form)
 * through the shared launcher (task 1577). Job Object accounting gives the real
 * process count and CPU time of the tree; machine-wide busy CPU over a fixed
 * window shows what happens outside it. Each is compared with an idle run. Runs
 * only on Windows with RAPITAS_MEASURE_PRIORITY=1; takes about six minutes.
 */
import { expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { measureInJob, type JobUsage } from './windows-priority-process-fixture';

const ENABLED = process.platform === 'win32' && process.env.RAPITAS_MEASURE_PRIORITY === '1';
const WINDOW_MS = 30_000;
const LAUNCHES = 20;
const ROUNDS = 3;

function busySeconds(): number {
  const ms = os.cpus().reduce((sum, { times }) => {
    return sum + times.user + times.nice + times.sys + times.irq;
  }, 0);
  return ms / 1000;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

async function windowOf(
  launches: number,
  command: string,
): Promise<{ host: number; job: JobUsage }> {
  const startedAt = Date.now();
  const before = busySeconds();
  const job = await measureInJob(launches, command);
  expect(Date.now() - startedAt).toBeLessThan(WINDOW_MS);
  await sleep(WINDOW_MS - (Date.now() - startedAt));
  return { host: busySeconds() - before, job };
}

const median = (values: number[]) => [...values].sort((a, b) => a - b)[values.length >> 1]!;
const round = (value: number) => +value.toFixed(2);

test.skipIf(process.platform !== 'win32')(
  'Job への割り当てが拒否されたら、負荷は1件も起動しない',
  async () => {
    const dir = mkdtempSync(join(os.tmpdir(), 'prio-job-'));
    const marker = join(dir, 'started');
    try {
      await expect(measureInJob(3, `type nul > "${marker}"`, true)).rejects.toThrow(
        'Job Object assignment failed',
      );
      expect(existsSync(marker)).toBe(false);
      // The same command does leave the marker once the worker is in a job.
      await measureInJob(1, `type nul > "${marker}"`);
      expect(existsSync(marker)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  },
  30_000,
);

test.skipIf(!ENABLED).each(['ver >nul', 'ver'])(
  `プロセス数と CPU 秒: %s を ${LAUNCHES} 回逐次で起動する`,
  async (command) => {
    const rows = [];
    for (let i = 0; i < ROUNDS; i += 1) {
      const idle = await windowOf(0, command);
      const loaded = await windowOf(LAUNCHES, command);
      rows.push({
        hostIdle: round(idle.host),
        hostLoaded: round(loaded.host),
        hostDelta: round(loaded.host - idle.host),
        processesIdle: idle.job.processes,
        processesLoaded: loaded.job.processes,
        jobCpuIdle: round(idle.job.cpuSeconds),
        jobCpuLoaded: round(loaded.job.cpuSeconds),
        jobCpuDelta: round(loaded.job.cpuSeconds - idle.job.cpuSeconds),
      });
    }
    for (const row of rows) console.log(`測定 ${command} ${JSON.stringify(row)}`);
    console.log(
      `中央値 ${command} ${JSON.stringify({
        processes: median(rows.map((r) => r.processesLoaded - r.processesIdle)),
        jobCpuDelta: median(rows.map((r) => r.jobCpuDelta)),
        hostDelta: median(rows.map((r) => r.hostDelta)),
      })}`,
    );
    expect(rows).toHaveLength(ROUNDS);
  },
  (ROUNDS * 2 + 1) * WINDOW_MS,
);
