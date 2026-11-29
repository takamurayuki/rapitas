/**
 * verify-round
 *
 * Pure logic for one verifier round (task 1583): parsing the verifier's
 * `## 場面の表`, finding the files changed since the previous round, and
 * sorting this round's unmet scenarios into repeat / new on changed code /
 * late (a new finding on code the previous rounds already saw unchanged) /
 * unattributed. Scenarios are matched by their stable id (`AC{n}-{perspective}`,
 * review-criteria), never by wording. Counting only — nothing here changes a
 * verdict. I/O lives in verify-round-io.ts.
 */
import { createHash } from 'crypto';
import { SCENARIO_PERSPECTIVES } from '../../agents/verification/review-criteria';

/** One parsed row of the verifier's scenario table. */
export interface ScenarioVerdictRow {
  id: string;
  files: string[];
  verdict: 'pass' | 'fail' | 'na' | 'unknown';
  evidence: string;
}

/** How an unmet scenario of this round relates to earlier rounds. */
export type RoundFindingClass =
  | 'initial'
  | 'repeat'
  | 'new_on_changed_code'
  | 'late'
  | 'unattributed';

/** One unmet scenario with its class. */
export interface ClassifiedFinding {
  id: string;
  files: string[];
  class: RoundFindingClass;
}

const ID_RE = new RegExp(`^AC\\d+-(?:${SCENARIO_PERSPECTIVES.join('|')})$`);

/**
 * Hash of the acceptance criteria — a re-plan that changes them starts round 1 again.
 *
 * @param criteria - Acceptance criteria / 受入条件
 * @returns sha256 hex prefix / ハッシュ
 */
export function criteriaHash(criteria: readonly string[]): string {
  return createHash('sha256')
    .update(JSON.stringify(criteria.map((c) => c.trim())))
    .digest('hex')
    .slice(0, 16);
}

/**
 * Hash of a verify.md body (identifies a re-send of the same report).
 *
 * @param content - verify.md / 検証結果
 * @returns sha256 hex prefix / ハッシュ
 */
export function contentHash(content: string): string {
  return createHash('sha256').update(content).digest('hex').slice(0, 16);
}

function verdictOf(cell: string): ScenarioVerdictRow['verdict'] {
  if (/❌|⚠️|⚠|未達|fail/i.test(cell)) return 'fail';
  if (/✅|達成|pass/i.test(cell)) return 'pass';
  if (/➖|対象外|n\/a/i.test(cell)) return 'na';
  return 'unknown';
}

/**
 * Parse `## 場面の表` (`| 場面ID | 対象ファイル | 判定 | 根拠 |`).
 *
 * @param md - verify.md / 検証結果
 * @returns Parsed rows, or null when the section is missing / 行（節が無ければ null）
 */
export function parseScenarioTable(md: string): ScenarioVerdictRow[] | null {
  const lines = md.split(/\r?\n/);
  const start = lines.findIndex((l) => /^#{2,3}\s*場面の表/.test(l.trim()));
  if (start < 0) return null;
  const rows: ScenarioVerdictRow[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (/^#{1,3}\s/.test(line)) break;
    if (!line.startsWith('|')) continue;
    const cells = line
      .replace(/^\||\|$/g, '')
      .split('|')
      .map((c) => c.trim());
    const id = (cells[0] ?? '').replace(/`/g, '');
    if (!ID_RE.test(id)) continue;
    const files = (cells[1] ?? '')
      .split(/[,、\s]+/)
      .map((f) => f.replace(/`/g, '').trim())
      .filter((f) => f && f !== '-' && f !== 'なし' && /[./]/.test(f));
    rows.push({ id, files, verdict: verdictOf(cells[2] ?? ''), evidence: cells[3] ?? '' });
  }
  return rows;
}

/**
 * Files whose content changed between two rounds (new, modified or deleted).
 *
 * @param before - path → hash at the previous round / 前回のハッシュ
 * @param now - path → hash now (`deleted` for a removed file) / 今回のハッシュ
 * @returns Changed paths / 変わったファイル
 */
export function changedSince(
  before: Readonly<Record<string, string>>,
  now: Readonly<Record<string, string>>,
): string[] {
  const paths = new Set([...Object.keys(before), ...Object.keys(now)]);
  return [...paths].filter((p) => before[p] !== now[p]).sort();
}

/**
 * Sort this round's unmet scenarios.
 *
 * A finding is `late` when this is round 2 or later, its id was not unmet in
 * any earlier round of the same criteria, it names at least one file, and
 * every named file is unchanged since the previous round. When either
 * round's hashes are unknown (null), round 2+ rows are all unattributed.
 *
 * @param p - Round number, this round's rows, earlier unmet ids, file hashes / 分類の入力
 * @returns Unmet scenarios with their class / 未達の場面と分類
 */
export function classifyRoundFindings(p: {
  round: number;
  rows: readonly ScenarioVerdictRow[];
  priorOpenIds: ReadonlySet<string>;
  /** null = could not be read (task 1583 F4). */
  previousFileHashes: Readonly<Record<string, string>> | null;
  fileHashes: Readonly<Record<string, string>> | null;
}): ClassifiedFinding[] {
  // NOTE: Task 1583 F4 — with either side unknown nothing can be told unchanged,
  // so every unmet row of round 2+ is unattributed (never late).
  const unknown = p.previousFileHashes === null || p.fileHashes === null;
  const changed = unknown ? [] : changedSince(p.previousFileHashes!, p.fileHashes!);
  // A report may name `services/x.ts` for git's `rapitas-backend/services/x.ts`.
  const isChanged = (file: string) => {
    const f = normalizePath(file);
    return changed.some((c) => c === f || c.endsWith(`/${f}`) || f.endsWith(`/${c}`));
  };
  const seen = new Set<string>();
  const out: ClassifiedFinding[] = [];
  for (const row of p.rows) {
    if (row.verdict !== 'fail' || seen.has(row.id)) continue;
    seen.add(row.id);
    const cls: RoundFindingClass =
      p.round <= 1
        ? 'initial'
        : unknown
          ? 'unattributed'
          : p.priorOpenIds.has(row.id)
            ? 'repeat'
            : row.files.length === 0
              ? 'unattributed'
              : row.files.every((f) => !isChanged(f))
                ? 'late'
                : 'new_on_changed_code';
    out.push({ id: row.id, files: row.files, class: cls });
  }
  return out;
}

/**
 * Normalise a path for comparison with git's paths (forward slashes, no `./`).
 *
 * @param path - A path as written in a report / 報告に書かれたパス
 * @returns Normalised path / 正規化したパス
 */
export function normalizePath(path: string): string {
  return path
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/:\d+(?::\d+)?$/, '');
}

/**
 * Count the classes.
 *
 * @param findings - Classified findings / 分類済みの指摘
 * @returns Count per class / 分類ごとの件数
 */
export function countByClass(
  findings: readonly ClassifiedFinding[],
): Record<RoundFindingClass, number> {
  const counts: Record<RoundFindingClass, number> = {
    initial: 0,
    repeat: 0,
    new_on_changed_code: 0,
    late: 0,
    unattributed: 0,
  };
  for (const f of findings) counts[f.class]++;
  return counts;
}
