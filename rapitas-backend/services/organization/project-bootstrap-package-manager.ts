/**
 * project-bootstrap-package-manager
 *
 * Decides which package manager a generated project uses and supplies the wording the
 * environment-setup task needs for it. Not responsible for running anything, nor for the
 * scaffold check's own detection (scaffold-check-runner), whose rules differ on purpose.
 */

import * as fs from 'fs';
import * as path from 'path';

export type BootstrapPackageManager = 'pnpm' | 'yarn' | 'bun' | 'npm';

/** How the setup task words one package manager. */
export const PACKAGE_MANAGER_WORDING: Record<
  BootstrapPackageManager,
  { exec: string; lockfile: string }
> = {
  pnpm: { exec: 'pnpm exec', lockfile: 'pnpm-lock.yaml' },
  yarn: { exec: 'yarn run', lockfile: 'yarn.lock' },
  bun: { exec: 'bunx', lockfile: 'bun.lock' },
  npm: { exec: 'npx --no-install', lockfile: 'package-lock.json' },
};

/** Checked top to bottom; anything unmatched is npm. */
const RULES: ReadonlyArray<{ name: BootstrapPackageManager; lockfiles: string[] }> = [
  { name: 'pnpm', lockfiles: ['pnpm-lock.yaml'] },
  { name: 'yarn', lockfiles: ['yarn.lock'] },
  { name: 'bun', lockfiles: ['bun.lock', 'bun.lockb'] },
];

/** `packageManager` of package.json, or '' when it cannot be read. */
function declaredPackageManager(workingDirectory: string): string {
  try {
    const raw = fs.readFileSync(path.join(workingDirectory, 'package.json'), 'utf-8');
    const value: unknown = JSON.parse(raw.replace(/^\uFEFF/, ''))?.packageManager;
    return typeof value === 'string' ? value : '';
  } catch {
    // Missing or broken manifest: the lockfiles still decide, and filing must not stop.
    return '';
  }
}

/**
 * Package manager of the project at a directory.
 *
 * @param workingDirectory - Project root / プロジェクトルート
 * @returns The first rule that matches, else npm / 最初に当たった判定、無ければ npm
 */
export function detectBootstrapPackageManager(workingDirectory: string): BootstrapPackageManager {
  const declared = declaredPackageManager(workingDirectory);
  const rule = RULES.find(
    ({ name, lockfiles }) =>
      declared.startsWith(`${name}@`) ||
      lockfiles.some((file) => fs.existsSync(path.join(workingDirectory, file))),
  );
  return rule?.name ?? 'npm';
}

/**
 * Constraints that only hold for a pnpm workspace.
 *
 * @param pm - Detected package manager / 判定結果
 * @returns The constraint for pnpm, otherwise none / pnpm のときだけ制約を返す
 */
export function workspaceConstraints(pm: BootstrapPackageManager): string[] {
  if (pm !== 'pnpm') return [];
  return [
    // 実測 2026-10-18 (#1058): タスク worktree の node_modules はメインへの
    // ジャンクションで、pnpm 12 はそれを task run state に使うのを拒否する
    // (ERR_PNPM_UNSAFE_TASK_RUN_STATE_PATH)。TempoRaid は start が
    // `pnpm --filter web dev` だったため runtime 検証が一度も起動できず、
    // 11 件が runtime=UNVERIFIED でブロックされた。`pnpm -C <dir> run <script>`
    // と `pnpm exec` は同じ worktree で動くことを実測済み。
    '`start` で `pnpm --filter` や `pnpm -r` を使わない。タスク worktree の node_modules は' +
      'ジャンクションなので、pnpm のワークスペースタスク実行は' +
      'ERR_PNPM_UNSAFE_TASK_RUN_STATE_PATH で必ず失敗する。' +
      'モノレポなら `pnpm -C <パッケージのパス> run <script>` を使う',
  ];
}
