/**
 * process-kill/child-process-binding
 *
 * Hands the backend's own `child_process` module to the shared process table
 * (scripts/process-kill/process-table.cjs). Imported for its side effect only.
 *
 * Why: bun's mock.module replaces `child_process` for ESM imports but not for
 * the shared CommonJS file's require(). Without this binding, a backend test
 * that mocks child_process still ran a real machine-wide PowerShell snapshot
 * on every agent spawn (~0.9 s each), and the Codex runner tests timed out.
 * In production both are the same module, so behaviour does not change.
 */
import * as childProcess from 'child_process';
import { bindChildProcess } from '../../../../scripts/process-kill/verified-kill.cjs';

bindChildProcess(childProcess);
