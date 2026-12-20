/**
 * ConcernTaskSpecOsv
 *
 * Spec for the task made from an osv-scanner advisory concern. Not responsible
 * for reading the advisory table or filing the concern.
 */
import type { ConcernTaskSpec } from './concern-task-spec';
import { FILE_SIZE, NO_FIX_NEEDED } from './concern-task-spec-fallback';

/** Location the CI watch puts on a concern that carries an advisory table. */
export const OSV_ADVISORY_LOCATION = 'osv-scanner:advisories';

const CHANGE_SCOPE =
  '変更はロックファイル、版を上げるための依存の指定（package.json、pnpm-workspace.yaml など）、直しを確かめるテストに限る';
const NO_INSTALL = 'worktree で install しない';
const NO_EXCLUDE = 'osv-scanner の除外に足して緑にしない';
const FIXED_OR_NEWER = '表の各行が修正版以上';

/**
 * How to bump an npm-family lockfile in a worktree. Shared by the auto-filed
 * dependency tasks: without a named operation, plans prescribe `--lockfile-only`
 * installs that the guard hook denies (task 2033).
 */
export const LOCKFILE_UPDATE_WITHOUT_INSTALL =
  'npm 系のロックファイル（bun.lock、package-lock.json、pnpm-lock.yaml）は、install 系コマンド（install / ci / update、--lockfile-only、--package-lock-only を含む）を使わず、ファイルを直接編集して版を上げる。https://registry.npmjs.org/<パッケージ>/<版> を curl で取得し、旧版の該当箇所の版・URL・integrity だけを新版の値に書き換える（版の下限を固定する場合は overrides の最上位の項目を package.json（pnpm は pnpm-workspace.yaml も）に書き、bun.lock と pnpm-lock.yaml は最上位の overrides にも同じ値を書く。package-lock.json は overrides を記録しないので、packages[""] を含むどこにも追記せず、解決された node_modules の項目だけを直す。入れ子や親パッケージ限定の overrides が必要な場合は何も書き換えず質問で止まる）。新旧で依存欄・bundleDependencies・bin・engines・os・cpu・libc・license・funding・deprecated・preinstall/install/postinstall スクリプトのどれかが違う、対象パッケージの項目で版・URL・integrity 以外の記述を変える必要がある、新しいパッケージが要る、依存元の範囲が新版を受け付けない、新版がロックファイルに既にある、レジストリの取得に失敗するか応答の version が要求した版と違う、のいずれかなら何も書き換えず質問で止まる。これ以外の形式のロックファイルを install せずに更新できない場合も、質問で止まる。';

/**
 * Goals, constraints and criteria of a dependency-vulnerability fix.
 *
 * @returns The spec / タスク仕様
 */
export function osvAdvisorySpec(): ConcernTaskSpec {
  return {
    goals: ['表の脆弱な依存を修正版以上に上げ、osv-scanner の赤を解消する'],
    constraints: [
      CHANGE_SCOPE,
      NO_INSTALL,
      NO_EXCLUDE,
      FIXED_OR_NEWER,
      FILE_SIZE,
      LOCKFILE_UPDATE_WITHOUT_INSTALL,
    ],
    acceptanceCriteria: [
      CHANGE_SCOPE,
      NO_INSTALL,
      NO_EXCLUDE,
      `${FIXED_OR_NEWER}になっていることを verify.md に行ごとに書く`,
      NO_FIX_NEEDED,
    ],
  };
}
