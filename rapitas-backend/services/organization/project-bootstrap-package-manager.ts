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

/** `packageManager` of a package.json text, or '' when it cannot be read. */
function declaredPackageManager(manifest: string | null): string {
  if (manifest === null) return '';
  try {
    const value: unknown = JSON.parse(manifest.replace(/^\uFEFF/, ''))?.packageManager;
    return typeof value === 'string' ? value : '';
  } catch {
    // Broken manifest: the lockfiles still decide, and filing must not stop.
    return '';
  }
}

/**
 * The package manager rule, for a project that need not exist on disk yet.
 *
 * @param manifest - Root package.json text, null when there is none / 無ければ null
 * @param hasFile - Whether the project root has a file of this name / ルートにファイルがあるか
 * @returns The first rule that matches, else npm / 最初に当たった判定、無ければ npm
 */
export function resolvePackageManager(
  manifest: string | null,
  hasFile: (name: string) => boolean,
): BootstrapPackageManager {
  const declared = declaredPackageManager(manifest);
  const rule = RULES.find(
    ({ name, lockfiles }) => declared.startsWith(`${name}@`) || lockfiles.some(hasFile),
  );
  return rule?.name ?? 'npm';
}

/**
 * Package manager of the project at a directory.
 *
 * @param workingDirectory - Project root / プロジェクトルート
 * @returns The first rule that matches, else npm / 最初に当たった判定、無ければ npm
 */
export function detectBootstrapPackageManager(workingDirectory: string): BootstrapPackageManager {
  let manifest: string | null = null;
  try {
    manifest = fs.readFileSync(path.join(workingDirectory, 'package.json'), 'utf-8');
  } catch {
    // Missing or unreadable manifest: the lockfiles alone decide.
  }
  return resolvePackageManager(manifest, (file) =>
    fs.existsSync(path.join(workingDirectory, file)),
  );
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
