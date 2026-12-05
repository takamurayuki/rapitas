/**
 * reader-launches.measure.test
 *
 * Task 1682 measurement (manual, Windows): runs the same sequence of real reads
 * for 60 s and counts the powershell.exe launches, once on the old one-shot path
 * (MEASURE_MODE=legacy) and once through the persistent reader (reader).
 * Skipped unless RAPITAS_MEASURE_LAUNCHES=1.
 *
 * Sequence per 60 s (20 calls): resource every 6 s (10), PID identity read every
 * 10 s (6), full table with the port at 0 s and 30 s (2), cpu at 0 s and 30 s (2).
 */
import { expect, mock, test } from 'bun:test';
import * as realChildProcess from 'child_process';

const ENABLED = process.env.RAPITAS_MEASURE_LAUNCHES === '1' && process.platform === 'win32';
const MODE = process.env.MEASURE_MODE === 'reader' ? 'reader' : 'legacy';
const SECONDS = Number(process.env.MEASURE_SECONDS || 60);

const counter = { launches: 0, pids: new Set<number>() };
type Launcher = (...args: unknown[]) => { pid?: number } | undefined;

/** Wrap a child_process launcher and count the calls that start PowerShell. */
function counted(name: 'spawn' | 'execFile' | 'spawnSync' | 'exec'): Launcher {
  const real = realChildProcess[name] as unknown as Launcher;
  return (...args: unknown[]) => {
    const result = real(...args);
    if (/powershell/i.test(String(args[0]))) {
      counter.launches += 1;
      if (result?.pid) counter.pids.add(result.pid);
    }
    return result;
  };
}

mock.module('child_process', () => ({
  ...realChildProcess,
  spawn: counted('spawn'),
  execFile: counted('execFile'),
  spawnSync: counted('spawnSync'),
  exec: counted('exec'),
}));

test.skipIf(!ENABLED)(
  `powershell launches for 60 s of reads (${MODE})`,
  async () => {
    const { readResourceSnapshot } = await import('./snapshot-reader');
    const { readTable } = await import('../../../../scripts/process-kill/verified-kill.cjs');
    const { readProcessSnapshot } = await import('../../system/rapitas-process-cpu');
    const reader = await import('../../../../scripts/process-kill/table/persistent-reader.cjs');
    // Set after the imports so it wins over the backend binding's default.
    reader.setPersistentReaderEnabled(MODE === 'reader');

    const scale = (SECONDS * 1000) / 60_000;
    const plan: Array<[number, () => Promise<unknown>]> = [];
    for (let i = 0; i < 10; i++) plan.push([i * 6000, () => readResourceSnapshot()]);
    for (let i = 0; i < 6; i++)
      plan.push([i * 10_000, () => readTable({ pids: [process.pid], timeoutMs: 5000 })]);
    for (const at of [0, 30_000]) {
      plan.push([at, () => readTable({ withPort: true, timeoutMs: 15_000 })]);
      plan.push([at, () => readProcessSnapshot()]);
    }
    const started = Date.now();
    let failures = 0;
    await Promise.all(
      plan.map(
        ([at, call]) =>
          new Promise<void>((resolve) =>
            setTimeout(() => {
              call().then(
                () => resolve(),
                () => {
                  failures += 1;
                  resolve();
                },
              );
            }, at * scale),
          ),
      ),
    );
    const left = started + SECONDS * 1000 - Date.now();
    if (left > 0) await new Promise((r) => setTimeout(r, left));
    const stats = reader.getReaderStats();
    reader.shutdownPersistentReader();
    console.log(
      JSON.stringify({
        mode: MODE,
        calls: plan.length,
        failures,
        powershellLaunches: counter.launches,
        distinctPids: counter.pids.size,
        readerFallbacks: stats.legacyCalls,
        durationMs: Date.now() - started,
      }),
    );
    expect(plan.length).toBe(20);
  },
  150_000,
);
