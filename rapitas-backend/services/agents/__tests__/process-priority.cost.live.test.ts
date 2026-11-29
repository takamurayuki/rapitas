/**
 * process-priority.cost.live.test
 *
 * Measurement, not an assertion of speed: 20 sequential shell launches through
 * the shared launcher, as machine-wide busy CPU seconds over a fixed window
 * minus an idle window of the same length (task 1577). Runs only on Windows
 * with RAPITAS_MEASURE_PRIORITY=1; takes about three minutes.
 */
import { expect, test } from 'bun:test';
import os from 'node:os';
import { spawnLowPriority } from '../process-priority';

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

async function windowOf(work: () => Promise<void>): Promise<number> {
  const startedAt = Date.now();
  const before = busySeconds();
  await work();
  expect(Date.now() - startedAt).toBeLessThan(WINDOW_MS);
  await sleep(WINDOW_MS - (Date.now() - startedAt));
  return busySeconds() - before;
}

async function load(): Promise<void> {
  for (let i = 0; i < LAUNCHES; i += 1) {
    await new Promise<void>((resolve, reject) => {
      const child = spawnLowPriority(
        'ver >nul',
        [],
        { shell: true, windowsHide: true, stdio: 'ignore' },
        'RAPITAS_VERIFY_QUIET',
        { platform: process.platform },
      );
      child.on('error', reject);
      child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`exit ${code}`))));
    });
  }
}

const median = (values: number[]) => [...values].sort((a, b) => a - b)[values.length >> 1]!;

test.skipIf(!ENABLED)(
  `CPU 秒: ver >nul を ${LAUNCHES} 回逐次で起動する`,
  async () => {
    const rows: Array<{ idle: number; loaded: number; delta: number }> = [];
    for (let round = 0; round < ROUNDS; round += 1) {
      const idle = await windowOf(async () => {});
      const loaded = await windowOf(load);
      rows.push({
        idle: +idle.toFixed(2),
        loaded: +loaded.toFixed(2),
        delta: +(loaded - idle).toFixed(2),
      });
    }
    console.log(
      `CPU秒の測定 ${JSON.stringify({ rows, medianDelta: median(rows.map((r) => r.delta)) })}`,
    );
    expect(rows).toHaveLength(ROUNDS);
  },
  (ROUNDS * 2 + 1) * WINDOW_MS,
);
