/**
 * scaffold-check-record
 *
 * Shape, storage and reading of the install/check result recorded for a generated project.
 * It does not run any command (scaffold-check-runner) and does not render the task body
 * (project-bootstrap-task).
 */
import * as fs from 'fs';
import * as path from 'path';

/** Location of the record, relative to the project root. Under `.git`, so git never tracks it. */
export const SCAFFOLD_CHECK_RECORD_PATH = path.join('.git', 'rapitas', 'scaffold-check.json');

/** A `running` record older than this is read as failed (nobody is left to finish it). */
export const RUNNING_STALE_MS = 40 * 60 * 1000;

/** How many trailing characters of a failed step's output are kept. */
export const OUTPUT_TAIL_CHARS = 2000;

/** Overall result. `running` means the check has started and not finished. */
export type ScaffoldCheckStatus = 'running' | 'passed' | 'failed' | 'not_run';

/** Result of one step. */
export type ScaffoldStepStatus = 'passed' | 'failed' | 'skipped';

/** One of install / lint / typecheck / test / build. */
export interface ScaffoldStepResult {
  name: string;
  /** Human-readable command, e.g. `bun install --ignore-scripts`. / 表示用コマンド */
  command: string;
  status: ScaffoldStepStatus;
  exitCode?: number | null;
  durationMs: number;
  /** Masked tail of the output, kept for failed steps only. / 失敗時のみの出力末尾 */
  outputTail?: string;
  reason?: string;
}

/** The persisted record. */
export interface ScaffoldCheckRecord {
  version: 1;
  status: ScaffoldCheckStatus;
  /** Epoch ms. */
  startedAt: number;
  /** Epoch ms. Absent while running. */
  finishedAt?: number;
  reason?: string;
  steps: ScaffoldStepResult[];
}

/**
 * Masks secret-looking values and keeps only the tail of the text.
 *
 * Masking runs BEFORE the cut so a token is never half-cut into something the masks miss.
 *
 * @param text - Raw command output / コマンド出力
 * @returns Masked tail, at most OUTPUT_TAIL_CHARS characters / マスク済みの末尾
 */
export function sanitizeOutput(text: string): string {
  const masked = text
    .replace(
      /\b([A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|KEY|AUTH)[A-Z0-9_]*)\s*[=:]\s*\S+/gi,
      (_m, name: string) => `${name}=***`,
    )
    // Credentials embedded in a URL (`scheme://user:pass@host`), e.g. a DB connection string.
    .replace(/(\w+:\/\/)[^\s/@:]+:[^\s/@]+@/g, (_m, scheme: string) => `${scheme}***@`)
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, '***');
  return masked.length > OUTPUT_TAIL_CHARS ? masked.slice(-OUTPUT_TAIL_CHARS) : masked;
}

/**
 * Writes the record atomically (temp file + rename) so a reader never sees half a file.
 *
 * @param projectPath - Project root / プロジェクトルート
 * @param record - Record to store / 保存する記録
 * @throws When the directory cannot be written, e.g. no `.git` / 書けないとき
 */
export function writeScaffoldCheckRecord(projectPath: string, record: ScaffoldCheckRecord): void {
  const target = path.join(projectPath, SCAFFOLD_CHECK_RECORD_PATH);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(record), 'utf8');
  fs.renameSync(tmp, target);
}

/**
 * Reads the record. Missing, unreadable or malformed files all mean "no record".
 * A `running` record past RUNNING_STALE_MS is returned as failed (no completion record).
 *
 * @param projectPath - Project root / プロジェクトルート
 * @param now - Clock, injectable for tests / 現在時刻（epoch ms）
 * @returns The record, or null when there is none / 記録、無ければ null
 */
export function readScaffoldCheckRecord(
  projectPath: string,
  now: number = Date.now(),
): ScaffoldCheckRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      fs.readFileSync(path.join(projectPath, SCAFFOLD_CHECK_RECORD_PATH), 'utf8'),
    );
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  if (parsed.status === 'running' && now - parsed.startedAt > RUNNING_STALE_MS) {
    return { ...parsed, status: 'failed', reason: '完了の記録なし', finishedAt: now };
  }
  return parsed;
}

const optional = (v: unknown, type: 'string' | 'number'): boolean =>
  v === undefined || typeof v === type;

function isStep(value: unknown): value is ScaffoldStepResult {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.name === 'string' &&
    typeof v.command === 'string' &&
    (v.status === 'passed' || v.status === 'failed' || v.status === 'skipped') &&
    typeof v.durationMs === 'number' &&
    (v.exitCode === undefined || v.exitCode === null || typeof v.exitCode === 'number') &&
    optional(v.outputTail, 'string') &&
    optional(v.reason, 'string')
  );
}

// NOTE: every field the task body reads is checked here, so a record that parses as JSON but
// has the wrong shape is "no record" instead of an exception while the task is being filed.
function isRecord(value: unknown): value is ScaffoldCheckRecord {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    v.version === 1 &&
    (v.status === 'running' ||
      v.status === 'passed' ||
      v.status === 'failed' ||
      v.status === 'not_run') &&
    typeof v.startedAt === 'number' &&
    optional(v.finishedAt, 'number') &&
    optional(v.reason, 'string') &&
    Array.isArray(v.steps) &&
    v.steps.every(isStep)
  );
}
