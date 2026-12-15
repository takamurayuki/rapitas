/**
 * ci-only-checks/gitleaks-check
 *
 * CI's "Secret scanning", scoped to this change (task 1686): the pinned
 * gitleaks binary over each commit since the diff base and over what is not
 * committed yet. When the binary is absent, of another version or fails, the
 * check says "not executed" and passes (operator decision) — it is never
 * reported as a pass. Installing gitleaks is not this module's job.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAX_DETAIL_CHARS, type VerificationCheck } from '../verification-check-types';
import { diffBaseRef } from '../verifier-changed-files';
import type { CmdResult } from '../verify-command-runner';
import { runArgv, stageAddedLines } from './diff-added-lines';

// NOTE: gitleaks-action at ff98106e4c7b2bc287b24eaf42907196329070c7 (pinned in
// .github/workflows/gitleaks.yml, no GITLEAKS_VERSION set) installs 8.24.3
// (src/index.js). Update this together with that pin.
export const GITLEAKS_VERSION = '8.24.3';

const WORKFLOW = '.github/workflows/gitleaks.yml';
const TIMEOUT_MS = 120_000;
/** gitleaks' --exit-code for "leaks found", as the CI action passes it. */
const LEAKS_CODE = 2;

// NOTE: Only subcommands measured under 3 s may skip the heavy slot (task 1805):
// `version` took 35 / 6 / 8 ms on the verification host (binary absent, so the
// time until the spawn failed). `git` and `dir` could not be measured, so they
// keep queueing behind other tasks' heavy commands.
const SLOTLESS_COMMANDS: ReadonlySet<string> = new Set(['version']);

/** Runs gitleaks with an argument list. */
export type GitleaksRun = (args: string[], cwd: string) => Promise<CmdResult>;

/** The real runner; an object so tests can replace it. */
export const gitleaksRunner: { run: GitleaksRun } = {
  run: (args, cwd) => {
    const env = { ...process.env };
    // CI sets neither: a host value would swap the rules.
    delete env.GITLEAKS_CONFIG;
    delete env.GITLEAKS_CONFIG_TOML;
    const heavy = !SLOTLESS_COMMANDS.has(args[0] ?? '');
    return runArgv('gitleaks', args, cwd, { heavy, timeoutMs: TIMEOUT_MS, env });
  },
};

interface Finding {
  RuleID?: string;
  File?: string;
  StartLine?: number;
  Commit?: string;
}

/** Findings of one scan, or why it gave no verdict. */
type ScanResult = { findings: Finding[] } | { error: string };

async function scan(
  run: GitleaksRun,
  args: string[],
  target: string,
  cwd: string,
  report: string,
): Promise<ScanResult> {
  const common = ['--redact', '--no-banner', '--exit-code', String(LEAKS_CODE)];
  const format = ['--report-format', 'json', '--report-path', report];
  const res = await run([...args, ...common, ...format, target], cwd);
  if (res.failure || (res.code !== 0 && res.code !== LEAKS_CODE)) {
    return { error: `gitleaks ${args[0]} が異常終了（code ${res.code} ${res.failure ?? ''}）` };
  }
  let findings: unknown;
  try {
    findings = JSON.parse(readFileSync(report, 'utf8'));
  } catch {
    findings = null;
  }
  if (!Array.isArray(findings)) return { error: `gitleaks ${args[0]} のレポートを読めません` };
  // Exit 2 says "leaks found": an empty report must not turn that into a pass.
  if (res.code === LEAKS_CODE && findings.length === 0) return { findings: [{}] };
  return { findings: findings as Finding[] };
}

/** File, line, rule and short commit only — never the matched value. */
function describeFinding(f: Finding): string {
  if (!f.File) return '（レポートに位置のない検出）';
  const commit = f.Commit ? ` (${f.Commit.slice(0, 8)})` : '';
  return `${f.File.replace(/\\/g, '/')}:${f.StartLine ?? '?'} ${f.RuleID ?? ''}${commit}`;
}

const notExecuted = (details: string): VerificationCheck => ({
  name: 'gitleaks',
  ran: false,
  ok: true,
  errorCount: 0,
  notExecuted: true,
  details: `${details}（必要な版 gitleaks ${GITLEAKS_VERSION}。秘密の検査は CI だけが行います）`,
});

/** Both scans; temporary files go under `tmp`. */
async function runScans(
  workdir: string,
  preferredBaseBranch: string | null | undefined,
  run: GitleaksRun,
  tmp: string[],
): Promise<{ results: ScanResult[]; notes: string[] }> {
  const makeTmp = () => {
    const dir = mkdtempSync(join(tmpdir(), 'rapitas-gitleaks-'));
    tmp.push(dir);
    return dir;
  };
  const reports = makeTmp();
  const results: ScanResult[] = [];
  const notes: string[] = [];
  const base = await diffBaseRef(workdir, preferredBaseBranch);
  if (base === 'HEAD') {
    notes.push('差分基準がないためコミット範囲は未走査');
  } else {
    // NOTE: Same range and flags as the action: CI scans every commit of the
    // PR, so a key added and later removed still fails.
    const logOpts = `--log-opts=--no-merges --first-parent ${base}..HEAD`;
    const report = join(reports, 'commits.json');
    results.push(await scan(run, ['git', logOpts], workdir, workdir, report));
  }
  const staged = makeTmp();
  // NOTE: A read failure here is this scan's failure only; a throw would drop
  // findings the commit scan already returned and turn them into "not executed".
  let stagedCount = 0;
  try {
    stagedCount = await stageAddedLines(workdir, staged);
  } catch (err) {
    results.push({ error: `未コミット分を読めません: ${String(err).slice(0, 200)}` });
  }
  if (stagedCount > 0) {
    const config = join(workdir, '.gitleaks.toml');
    const args = [
      'dir',
      ...(existsSync(config) ? ['--config', config] : []),
      '--gitleaks-ignore-path',
      workdir,
    ];
    // Scanning `.` keeps reported paths repository-relative.
    results.push(await scan(run, args, '.', staged, join(reports, 'uncommitted.json')));
  }
  return { results, notes };
}

/**
 * Secret scanning with the rules CI uses, limited to this change.
 *
 * @param workdir - Worktree root / worktree ルート
 * @param preferredBaseBranch - Branch the worktree was cut from / 分岐元ブランチ
 * @param deps - Test override for the runner / テスト用の実行器差し替え
 * @returns The check, or null when CI of this repository has no gitleaks / 対象外なら null
 */
export async function gitleaksCheck(
  workdir: string,
  preferredBaseBranch?: string | null,
  deps: { run?: GitleaksRun } = {},
): Promise<VerificationCheck | null> {
  if (!existsSync(join(workdir, WORKFLOW))) return null;
  const run = deps.run ?? gitleaksRunner.run;
  const started = Date.now();
  const elapsed = () => `所要 ${Date.now() - started} ms`;
  const tmp: string[] = [];
  try {
    const version = await run(['version'], workdir);
    if (version.failure || version.code !== 0) {
      return notExecuted('gitleaks の実行ファイルを起動できません');
    }
    const found = version.stdout.trim().replace(/^v/, '');
    if (found !== GITLEAKS_VERSION) {
      return notExecuted(`gitleaks の版が違います（検出した版 ${found.slice(0, 40)}）`);
    }
    const { results, notes } = await runScans(workdir, preferredBaseBranch, run, tmp);
    const findings = results.flatMap((r) => ('findings' in r ? r.findings : []));
    const errors = results.flatMap((r) => ('error' in r ? [r.error] : []));
    if (findings.length === 0 && errors.length > 0) {
      return notExecuted(`${errors.join(' / ')} ${elapsed()}`);
    }
    const lines = findings.map(describeFinding);
    const files = findings.flatMap((f) => (f.File ? [f.File.replace(/\\/g, '/')] : []));
    const head = findings.length
      ? `秘密情報の検出（gitleaks ${GITLEAKS_VERSION}）`
      : `gitleaks ${GITLEAKS_VERSION}: 変更分に検出なし`;
    return {
      name: 'gitleaks',
      ran: true,
      ok: findings.length === 0,
      errorCount: findings.length,
      ...(files.length ? { failureFiles: [...new Set(files)] } : {}),
      details: [head, elapsed(), ...notes, ...errors, ...lines]
        .join('\n')
        .slice(0, MAX_DETAIL_CHARS),
    };
  } catch (err) {
    return notExecuted(`gitleaks の検査を完了できません: ${String(err).slice(0, 300)}`);
  } finally {
    for (const dir of tmp) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* the OS temp cleanup collects it */
      }
    }
  }
}
