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
      'install せずにロックファイルを更新できない場合は、質問で止まる',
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
