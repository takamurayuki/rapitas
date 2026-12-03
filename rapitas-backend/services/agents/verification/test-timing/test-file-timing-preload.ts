/**
 * test-file-timing-preload
 *
 * Loaded into a scoped `bun test` run with `--preload`: appends one line per
 * test file (path and start time) to the file named by RAPITAS_TEST_TIMING_FILE.
 * Not responsible for aggregation — the parent process does that, because this
 * process is killed when the run times out.
 */
import { appendFileSync } from 'node:fs';

const target = process.env.RAPITAS_TEST_TIMING_FILE;
if (target) {
  try {
    // NOTE: Synchronous on purpose — the line must be on disk before a timeout kill.
    appendFileSync(target, `${JSON.stringify({ file: Bun.main, at: Date.now() })}\n`);
  } catch {
    // Timing is evidence only; it must never change the outcome of the run.
  }
}
