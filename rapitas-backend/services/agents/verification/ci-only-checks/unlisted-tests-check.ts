/**
 * ci-only-checks/unlisted-tests-check
 *
 * CI's `pretest:ci` registration check, scoped to the test files this change adds
 * or edits (task 1836), plus the placement rule for tests that load the SQLite
 * client. The judgement is scripts/find-unlisted-tests. Violations of unchanged
 * files and pin drift never fail it — CI still judges the whole tree.
 */
import { existsSync, readFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { MANIFESTS, loadUnlistedInput } from '../../../../scripts/check-unlisted-tests';
import {
  findUnlistedTests,
  isTestFilePath,
  normalizePath,
  type UnlistedReport,
} from '../../../../scripts/find-unlisted-tests';
import { MAX_DETAIL_CHARS, type VerificationCheck } from '../verification-check-types';

const BACKEND = 'rapitas-backend';
const GATE_SCRIPT = `${BACKEND}/scripts/check-unlisted-tests.ts`;
const [CI_LIST, ROUTE_LIST, SQLITE_LIST] = MANIFESTS;
const SQLITE_CLIENT = /(^|\/)generated\/prisma-sqlite(\/|$)/;

/** One kind of violation: what to do, and the test files it applies to. */
interface Finding {
  heading: string;
  /** Backend-relative paths, as the gate lists write them. */
  paths: string[];
  lines?: string[];
}

/**
 * Whether the repository has CI's registration check at all.
 *
 * @param workdir - Worktree root / worktree ルート
 * @returns true when the check applies / 検査の対象なら true
 */
export function hasUnlistedTestsGate(workdir: string): boolean {
  return existsSync(join(workdir, GATE_SCRIPT));
}

/** Changed backend test files that still exist, relative to rapitas-backend/. */
function changedTests(workdir: string, allChanged: string[]): string[] {
  const relative = allChanged
    .map(normalizePath)
    .filter((f) => f.startsWith(`${BACKEND}/`) && isTestFilePath(f))
    .filter((f) => existsSync(join(workdir, f)))
    .map((f) => f.slice(BACKEND.length + 1));
  return [...new Set(relative)].sort();
}

/** Loads at runtime only: `import type` and type-only uses are trimmed away. */
function loadsSqliteClient(file: string): boolean {
  const extension = extname(file);
  const loader =
    extension === '.tsx' ? 'tsx' : extension === '.ts' ? 'ts' : extension === '.jsx' ? 'jsx' : 'js';
  // NOTE: A parser, not a regex — import text inside a string or comment is not a load.
  const transpiler = new Bun.Transpiler({ loader, trimUnusedImports: true });
  return transpiler
    .scanImports(readFileSync(file, 'utf8'))
    .some((imported) => SQLITE_CLIENT.test(imported.path));
}

function findings(
  targets: string[],
  report: UnlistedReport,
  manifests: readonly (readonly string[])[],
  sqliteTests: Set<string>,
): Finding[] {
  const unlisted = targets.filter((f) => report.unlisted.includes(f));
  const lists = manifests.map((entries) => new Set(entries.map(normalizePath)));
  const misplaced = targets.filter(
    (f) => sqliteTests.has(f) && (lists[0]!.has(f) || lists[1]!.has(f)),
  );
  const stale = targets.flatMap((f) =>
    report.staleBaseline.filter((line) => line.startsWith(`${f} (`)).map((line) => ({ f, line })),
  );
  return [
    {
      heading: `未登録: scripts/${CI_LIST} に足してください（ルートの回帰テストは ${ROUTE_LIST}）`,
      paths: unlisted.filter((f) => !sqliteTests.has(f)),
    },
    {
      heading: `未登録（SQLite の生成物を読む）: scripts/${SQLITE_LIST} に足してください`,
      paths: unlisted.filter((f) => sqliteTests.has(f)),
    },
    {
      heading: `置き場所違い（SQLite の生成物を読むテストは Linux の他のジョブで読み込めません）: ${CI_LIST} / ${ROUTE_LIST} から外し、scripts/${SQLITE_LIST} だけに載せてください`,
      paths: misplaced,
    },
    {
      heading: '二重登録: 一覧と scripts/ci-gate-unlisted-exclusions.json の片方から外してください',
      paths: targets.filter((f) => report.doubleBooked.includes(f)),
    },
    {
      heading:
        'ベースラインの残り: scripts/ci-gate-unlisted-baseline.txt の該当行を先頭 "-" で無効化し、scripts/find-unlisted-tests.ts の固定値を合わせてください',
      paths: stale.map((s) => s.f),
      lines: stale.map((s) => s.line),
    },
  ].filter((finding) => finding.paths.length > 0);
}

function judge(workdir: string, targets: string[]): VerificationCheck | null {
  const backend = join(workdir, BACKEND);
  const input = loadUnlistedInput(backend);
  // CI's walk decides what counts as a test (tests/integration/ and so on do not).
  const scanned = new Set(input.testFiles);
  const judged = targets.filter((f) => scanned.has(f));
  if (judged.length === 0) return null;

  const report = findUnlistedTests(input);
  const sqliteTests = new Set(judged.filter((f) => loadsSqliteClient(join(backend, f))));
  const found = findings(judged, report, input.manifests, sqliteTests);
  const failed = [...new Set(found.flatMap((finding) => finding.paths))].sort();

  // Violations lead, so truncation can only cut the reference notes and long tails.
  const violations = found.flatMap((finding) => [
    finding.heading,
    ...(finding.lines ?? finding.paths).map((line) => `  - ${line}`),
  ]);
  const summary = failed.length
    ? violations
    : [`変更したテスト ${judged.length} ファイルの登録と置き場所に問題はありません`];
  const notes = report.pinMismatches.length
    ? ['参考（合否に含めない固定値のずれ）:', ...report.pinMismatches.map((line) => `  - ${line}`)]
    : [];
  return {
    name: 'unlisted-tests',
    ran: true,
    ok: failed.length === 0,
    errorCount: failed.length,
    ...(failed.length ? { failureFiles: failed.map((f) => `${BACKEND}/${f}`) } : {}),
    details: [...summary, ...notes].join('\n').slice(0, MAX_DETAIL_CHARS),
  };
}

/**
 * CI's registration check for the test files this change adds or edits.
 *
 * @param workdir - Worktree root / worktree ルート
 * @param allChanged - Every changed path / 全変更パス
 * @returns The check; unverifiable when an input cannot be read / 検査結果
 */
export function unlistedTestsCheck(workdir: string, allChanged: string[]): VerificationCheck {
  const skipped: VerificationCheck = {
    name: 'unlisted-tests',
    ran: false,
    ok: true,
    errorCount: 0,
    details: '対象なし（バックエンドのテストを足していないか、CI の走査対象外です）',
  };
  try {
    const targets = changedTests(workdir, allChanged);
    if (targets.length === 0) return skipped;
    return judge(workdir, targets) ?? skipped;
  } catch (err) {
    // Fail closed: an input that cannot be read measured nothing.
    return {
      ...skipped,
      ok: false,
      unverifiable: true,
      details: `テストの登録の検査を実行できません: ${String(err)}`.slice(0, MAX_DETAIL_CHARS),
    };
  }
}
