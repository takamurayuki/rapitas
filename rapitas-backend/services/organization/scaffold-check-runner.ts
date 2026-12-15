/**
 * scaffold-check-runner
 *
 * Runs install -> lint -> typecheck -> test -> build in a generated project and returns the
 * result as a ScaffoldCheckRecord. Command execution is injected so the decision table can be
 * tested without processes. It does not persist the record (scaffold-check-launcher does).
 */
import * as fs from 'fs';
import * as path from 'path';
import {
  buildChildEnv,
  defaultExec,
  type CommandSpec,
  type ExecOptions,
  type ExecResult,
} from './scaffold-check-exec';
import {
  sanitizeOutput,
  type ScaffoldCheckRecord,
  type ScaffoldStepResult,
} from './scaffold-check-record';

/** Injected collaborators. */
export interface ScaffoldCheckDeps {
  exec: (spec: CommandSpec, opts: ExecOptions) => Promise<ExecResult>;
  isInstalled: (pm: PackageManager, cwd: string) => Promise<boolean>;
  now: () => number;
}

/** Supported package managers. */
export type PackageManager = 'bun' | 'pnpm' | 'yarn' | 'npm';

/** Time limits per step (ms). */
export const INSTALL_TIMEOUT_MS = 300_000;
export const STEP_TIMEOUT_MS = 180_000;

/** Script names run after install, in order. */
export const CHECK_STEPS = ['lint', 'typecheck', 'test', 'build'] as const;

const LOCKFILES: ReadonlyArray<[string, PackageManager]> = [
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['package-lock.json', 'npm'],
];

/**
 * Decides the package manager from lockfiles, then `packageManager`.
 *
 * @param projectPath - Project root / プロジェクトルート
 * @param manifest - Parsed package.json / package.json の内容
 * @returns The manager, or a reason it cannot be decided / 決定結果か理由
 */
export function detectPackageManager(
  projectPath: string,
  manifest: Record<string, unknown>,
): { pm: PackageManager } | { reason: string } {
  const found = new Set<PackageManager>();
  for (const [file, pm] of LOCKFILES) {
    if (fs.existsSync(path.join(projectPath, file))) found.add(pm);
  }
  if (found.size > 1) return { reason: `lockfile が衝突: ${[...found].join(' / ')}` };
  const [only] = [...found];
  if (only) return { pm: only };
  const declared =
    typeof manifest.packageManager === 'string' ? manifest.packageManager.split('@')[0] : '';
  if (declared === 'bun' || declared === 'pnpm' || declared === 'yarn' || declared === 'npm') {
    return { pm: declared };
  }
  return { reason: 'パッケージマネージャを決められない（lockfile も packageManager も無い）' };
}

/** Yarn generation. `unknown` means the sources are missing or contradict each other. */
export type YarnGeneration = 'classic' | 'berry' | 'unknown';

/**
 * Decides the Yarn generation from `packageManager` and `yarn.lock`. A missing source is
 * ignored; two sources that disagree, or none at all, give `unknown` so that nothing is
 * installed on a guess (a wrong guess can run lifecycle scripts on the backend host).
 *
 * @param projectPath - Project root / プロジェクトルート
 * @param manifest - Parsed package.json / package.json の内容
 * @returns classic (1.x), berry (2+) or unknown / 世代
 */
export function detectYarnGeneration(
  projectPath: string,
  manifest: Record<string, unknown>,
): YarnGeneration {
  const declared = typeof manifest.packageManager === 'string' ? manifest.packageManager : '';
  const major = /^yarn@(\d+)\./.exec(declared) ?? /^yarn@(\d+)$/.exec(declared);
  const fromManifest: YarnGeneration | null = major
    ? Number(major[1]) >= 2
      ? 'berry'
      : Number(major[1]) === 1
        ? 'classic'
        : null
    : null;
  let fromLock: YarnGeneration | null = null;
  try {
    // NOTE: whole-line matches only. A substring test let a comment such as
    // `# example: __metadata:` pass as evidence of a generation.
    const head = fs.readFileSync(path.join(projectPath, 'yarn.lock'), 'utf8').slice(0, 4000);
    const isClassic = /^# yarn lockfile v1[ \t]*\r?$/m.test(head);
    const isBerry = /^__metadata:[ \t]*\r?$/m.test(head);
    if (isClassic && isBerry) return 'unknown';
    fromLock = isClassic ? 'classic' : isBerry ? 'berry' : null;
  } catch (err) {
    // Only "no lockfile" is the absence of evidence. EACCES, EISDIR etc. mean the file exists
    // but cannot be read, so the generation is not known.
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return 'unknown';
  }
  if (fromManifest && fromLock && fromManifest !== fromLock) return 'unknown';
  return fromManifest ?? fromLock ?? 'unknown';
}

/**
 * Command for installing dependencies with lifecycle scripts off, so generated dependencies'
 * postinstall hooks never run on the backend host. Yarn 2+ has no `--ignore-scripts`; it is
 * stopped by `YARN_ENABLE_SCRIPTS=false` in the child env instead.
 *
 * @param pm - Package manager / パッケージマネージャ
 * @param yarn - Yarn generation (only read when pm is yarn) / Yarn の世代
 * @returns Argument-array command / 引数配列のコマンド
 */
export function installCommand(pm: PackageManager, yarn: YarnGeneration = 'classic'): CommandSpec {
  if (pm === 'yarn' && yarn === 'berry') {
    return { file: pm, args: ['install'], extraEnv: { YARN_ENABLE_SCRIPTS: 'false' } };
  }
  return { file: pm, args: ['install', '--ignore-scripts'] };
}

/**
 * Command for running a package.json script.
 *
 * @param pm - Package manager / パッケージマネージャ
 * @param script - Script name / スクリプト名
 * @returns Argument-array command / 引数配列のコマンド
 */
export function scriptCommand(pm: PackageManager, script: string): CommandSpec {
  return pm === 'yarn' ? { file: pm, args: [script] } : { file: pm, args: ['run', script] };
}

const defaultDeps: ScaffoldCheckDeps = {
  exec: (spec, opts) => defaultExec(spec, opts),
  isInstalled: async (pm, cwd) => {
    const r = await defaultExec(
      { file: pm, args: ['--version'] },
      { cwd, env: buildChildEnv(), timeoutMs: 15_000 },
    );
    return r.exitCode === 0;
  },
  now: () => Date.now(),
};

const display = (spec: CommandSpec): string =>
  [
    ...Object.entries(spec.extraEnv ?? {}).map(([k, v]) => `${k}=${v}`),
    spec.file,
    ...spec.args,
  ].join(' ');

/**
 * Runs the install and checks and returns the final record.
 *
 * Stops at the first failing step. A script missing from package.json is `skipped` and is not
 * counted as passed.
 *
 * @param projectPath - Generated project root / 生成プロジェクトのルート
 * @param deps - Injected executor, manager probe and clock / 注入された依存
 * @returns Final record (status passed, failed or not_run) / 最終の記録
 */
export async function runScaffoldCheck(
  projectPath: string,
  deps: ScaffoldCheckDeps = defaultDeps,
): Promise<ScaffoldCheckRecord> {
  const startedAt = deps.now();
  const done = (
    status: ScaffoldCheckRecord['status'],
    steps: ScaffoldStepResult[],
    reason?: string,
  ): ScaffoldCheckRecord => ({
    version: 1,
    status,
    startedAt,
    finishedAt: deps.now(),
    ...(reason ? { reason } : {}),
    steps,
  });

  const manifestPath = path.join(projectPath, 'package.json');
  if (!fs.existsSync(manifestPath)) return done('not_run', [], 'マニフェスト無し');
  let manifest: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error();
    manifest = parsed as Record<string, unknown>;
  } catch {
    return done('not_run', [], 'マニフェストを読めない');
  }

  const detected = detectPackageManager(projectPath, manifest);
  if ('reason' in detected) return done('not_run', [], detected.reason);
  const { pm } = detected;
  const yarn: YarnGeneration =
    pm === 'yarn' ? detectYarnGeneration(projectPath, manifest) : 'classic';
  if (yarn === 'unknown') {
    return done('not_run', [], 'Yarn の世代を決められない（資料が無いか矛盾している）');
  }
  if (!(await deps.isInstalled(pm, projectPath)))
    return done('not_run', [], `${pm} がこの端末に入っていない`);

  const scripts =
    typeof manifest.scripts === 'object' && manifest.scripts !== null
      ? (manifest.scripts as Record<string, unknown>)
      : {};
  const env = buildChildEnv();
  const steps: ScaffoldStepResult[] = [];
  const plan: Array<{
    name: string;
    spec: CommandSpec;
    timeoutMs: number;
    present: boolean;
  }> = [
    {
      name: 'install',
      spec: installCommand(pm, yarn),
      timeoutMs: INSTALL_TIMEOUT_MS,
      present: true,
    },
    ...CHECK_STEPS.map((name) => ({
      name,
      spec: scriptCommand(pm, name),
      timeoutMs: STEP_TIMEOUT_MS,
      present: typeof scripts[name] === 'string',
    })),
  ];

  for (const step of plan) {
    const command = display(step.spec);
    if (!step.present) {
      steps.push({
        name: step.name,
        command,
        status: 'skipped',
        durationMs: 0,
        reason: 'scripts に無い',
      });
      continue;
    }
    const t0 = deps.now();
    let result: ExecResult;
    try {
      result = await deps.exec(step.spec, {
        cwd: projectPath,
        env,
        timeoutMs: step.timeoutMs,
      });
    } catch (err) {
      result = { exitCode: null, output: String(err), timedOut: false };
    }
    const durationMs = deps.now() - t0;
    if (result.exitCode === 0 && !result.timedOut) {
      steps.push({ name: step.name, command, status: 'passed', exitCode: 0, durationMs });
      continue;
    }
    const reason = result.timedOut ? '時間切れ' : `終了コード ${result.exitCode ?? '不明'}`;
    steps.push({
      name: step.name,
      command,
      status: 'failed',
      exitCode: result.exitCode,
      durationMs,
      outputTail: sanitizeOutput(result.output),
      reason,
    });
    return done('failed', steps, `${step.name}: ${reason}`);
  }

  const skipped = steps.filter((s) => s.status === 'skipped').map((s) => s.name);
  return done('passed', steps, skipped.length > 0 ? `skipped: ${skipped.join(', ')}` : undefined);
}
