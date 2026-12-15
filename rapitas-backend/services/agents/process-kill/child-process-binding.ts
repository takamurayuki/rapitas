/**
 * process-kill/child-process-binding
 *
 * Hands the backend's own `child_process` module to the shared process table
 * (scripts/process-kill/table/child-process.cjs), and turns the persistent
 * process-table reader and its launch-count log on for this process. Imported
 * for its side effect only.
 *
 * Why: bun's mock.module replaces `child_process` for ESM imports but not for
 * the shared CommonJS file's require(). Without this binding, a backend test
 * that mocks child_process still ran a real machine-wide PowerShell snapshot
 * on every agent spawn (~0.9 s each), and the Codex runner tests timed out.
 * In production both are the same module, so behaviour does not change.
 *
 * Why the reader is turned on here: this file is loaded by both backend
 * processes (server and agent worker) through process-tree-kill, and by no node
 * script, so dev.js and run-checked keep the one-shot reads. Under bun test
 * (NODE_ENV=test) the reader stays off (task 1682), except for spawn identity
 * reads while child_process is not mocked (task 1865, reader-enablement.cjs).
 */
import * as childProcess from 'child_process';
import {
  bindChildProcess,
  enableByDefault,
} from '../../../../scripts/process-kill/table/persistent-reader.cjs';
import { startReaderStatsLog } from '../process-snapshot/reader-stats-log';

bindChildProcess(childProcess);
enableByDefault();
startReaderStatsLog();
