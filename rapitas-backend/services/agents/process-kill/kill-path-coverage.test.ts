/**
 * kill-path-coverage.test
 *
 * Task 1575: every PID/name force-kill in rapitas goes through the shared
 * identity-verified kill. This scans the repository's TS/JS/PowerShell for
 * direct kills (`taskkill`, `Stop-Process`, `process.kill(` with a real
 * signal, `.Kill()`, `kill -9`, a spawned `kill`) outside the allow-list, and
 * checks that every file in the research's kill-path table imports the shared
 * kill. Comment lines are ignored; strings are not.
 *
 * Out of scope by design (see verify.md): ChildProcess handle kills
 * (`child.kill()` — the handle never refers to a reused PID), signal-0
 * liveness probes, Rust (src-tauri), and test files.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync, statSync } from 'fs';
import { join, relative, sep } from 'path';

const ROOT = join(import.meta.dir, '..', '..', '..', '..');

/** Files allowed to contain kill words, each with the reason. */
const ALLOWED: Record<string, string> = {
  'scripts/process-kill/process-table.cjs': 'the shared executor: handle-verified Kill()',
  'scripts/process-kill/verified-kill.cjs': 'the shared module',
  'scripts/primary-guard-hook.cjs': 'parses agent commands to refuse kills; runs none',
  'rapitas-backend/services/agents/claude-code/claude-args.ts': 'deny-list strings for the CLI',
  'rapitas-backend/services/agents/process-kill/kill-command-audit.ts':
    'parses agent commands for the audit; runs none',
  'rapitas-backend/services/system/log-health-suppression-rules.ts': 'log text patterns',
  'rapitas-backend/services/system/log-health-suppression-rules.runtime.ts': 'log text patterns',
  'rapitas-backend/services/system/log-health-suppressions.fixtures.ts': 'log text fixtures',
  'rapitas-backend/services/workflow/ci-repair-guidance.ts': 'prompt text forbidding kills',
  'rapitas-backend/services/workflow/primary-checkout-guidance.ts': 'prompt text forbidding kills',
};

const SCAN_DIRS = [
  'rapitas-backend',
  'rapitas-desktop/scripts',
  'rapitas-frontend/scripts',
  'scripts',
];
const SKIP_DIRS = new Set([
  'node_modules',
  'generated',
  '.next',
  '.verification-logs',
  'dist',
  'build',
]);
const EXT = /\.(ts|tsx|js|cjs|mjs|ps1)$/;
const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$|[\\/]__tests__[\\/]|\.d\.c?ts$/;

const KILL_PATTERNS: Array<[string, RegExp]> = [
  ['taskkill', /\btaskkill\b/i],
  ['Stop-Process', /\bStop-Process\b/i],
  ['.Kill()', /\.Kill\(\s*\)/],
  ['kill -9', /\bkill\s+-9\b/],
  ['spawned kill', /['"]kill['"]\s*,/],
  // A real call always passes a pid; `process.kill()` alone is log text.
  ['process.kill', /(^|[^.\w$])process\.kill\(\s*[^)\s]/],
];
const SIGNAL_ZERO = /(^|[^.\w$])process\.kill\(\s*[^,()]+,\s*0\s*\)/;
const COMMENT = /^\s*(\/\/|\*|\/\*|#|::|REM\b)/i;

/**
 * Lines of `text` that contain a direct kill.
 *
 * @param text - Source text / ソース
 * @returns Offending lines with the matched pattern / 該当行
 */
export function findDirectKills(text: string): Array<{ line: number; kind: string; text: string }> {
  const out: Array<{ line: number; kind: string; text: string }> = [];
  text.split('\n').forEach((raw, i) => {
    if (COMMENT.test(raw)) return;
    for (const [kind, re] of KILL_PATTERNS) {
      if (!re.test(raw)) continue;
      if (kind === 'process.kill' && SIGNAL_ZERO.test(raw)) continue;
      out.push({ line: i + 1, kind, text: raw.trim() });
      break;
    }
  });
  return out;
}

/**
 * Files allowed to name the backend-stop policy: dev.js's restart, cleanup and
 * port-freeing, the backend's port-freeing, and the shared module.
 */
const BACKEND_POLICY_USERS = [
  'rapitas-desktop/scripts/dev.js',
  'rapitas-desktop/scripts/dev-owner.cjs',
  'rapitas-backend/scripts/dev/port-utils.ts',
  'scripts/process-kill/backend-policy.cjs',
  'scripts/process-kill/verified-kill.cjs',
];

/**
 * Whether a file outside the allowed set names the backend-stop policy.
 *
 * @param text - Source text / ソース
 * @param file - Repo-relative path / リポジトリ相対パス
 * @returns True when it is a misuse / 許可外の使用なら true
 */
export function findBackendPolicyMisuse(text: string, file: string): boolean {
  if (BACKEND_POLICY_USERS.includes(file)) return false;
  return /allow-verified-own-backend|ALLOW_OWN_BACKEND/.test(text);
}

const PRIORITY_FILE = 'rapitas-backend/services/agents/process-priority.ts';

/**
 * Whether `spawnLowPriorityUntracked` records the spawned child's identity
 * (every low-priority spawn, spawnLowPriority and spawnQuiet go through it).
 *
 * @param src - process-priority.ts source / ソース
 * @returns True when the record call is inside that function / 記録があれば true
 */
export function spawnEntryRecordsIdentity(src: string): boolean {
  const start = src.indexOf('export function spawnLowPriorityUntracked(');
  if (start < 0) return false;
  const end = src.indexOf('\nexport function ', start + 1);
  return /recordSpawnIdentity\(child/.test(src.slice(start, end < 0 ? undefined : end));
}

function walk(dir: string, acc: string[]): string[] {
  let entries: string[] = [];
  try {
    entries = readdirSync(dir);
  } catch {
    return acc;
  }
  for (const name of entries) {
    if (SKIP_DIRS.has(name)) continue;
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) walk(full, acc);
    else if (EXT.test(name) && !TEST_FILE.test(full)) acc.push(full);
  }
  return acc;
}

const rel = (p: string) => relative(ROOT, p).split(sep).join('/');
const read = (file: string) => readFileSync(join(ROOT, file), 'utf8');
const codeOnly = (source: string) =>
  source
    .split('\n')
    .filter((line) => !COMMENT.test(line))
    .join('\n');
const VERIFY = 'rapitas-backend/services/agents/verification';

function runtimePassesRecordedExecutable(source: string): boolean {
  return /targets:\s*identities\.map\(\(identity\)\s*=>\s*\(\{[^}]*\bexe:\s*identity\.exe\b/.test(
    codeOnly(source),
  );
}

function playwrightUsesVerificationStop(source: string): boolean {
  const code = codeOnly(source);
  return (
    /import\s*\{[^}]*\bkillProcessTree\b[^}]*\}\s*from\s*['"]\.\.\/verify-command-runner['"]/.test(
      code,
    ) &&
    /\bkillTree\s*=\s*killProcessTree\s*,/.test(code) &&
    /\bkillTree\(proc\)/.test(code)
  );
}

describe('every force-kill goes through the verified kill (task 1575)', () => {
  test('runtime, verification, Playwright, and owner-exit use the verified stop entry points', () => {
    const runtime = read(`${VERIFY}/runtime-smoke/runtime-process-stop.ts`);
    const playwright = read(`${VERIFY}/runtime-smoke/playwright-worker-client.ts`);
    expect(runtimePassesRecordedExecutable(runtime)).toBe(true);
    expect(runtimePassesRecordedExecutable(runtime.replace('exe: identity.exe,', ''))).toBe(false);
    expect(playwrightUsesVerificationStop(playwright)).toBe(true);
    expect(
      playwrightUsesVerificationStop(playwright.replace('killTree = killProcessTree,', '')),
    ).toBe(false);
    expect(codeOnly(read(`${VERIFY}/verify-command-runner.ts`))).toMatch(
      /function killProcessTree\(child: ChildProcess\): void\s*\{[\s\S]*?void killChildTreeVerifiedAsync\(child,/,
    );
    expect(codeOnly(runtime)).toMatch(/\bawait kill\(\{[\s\S]*?source:\s*'runtime-smoke'/);
    expect(findDirectKills(runtime)).toEqual([]);
    expect(findDirectKills(`${runtime}\n\$p.Kill()`).at(-1)?.kind).toBe('.Kill()');
    expect(codeOnly(read('rapitas-backend/services/system/owner-watch.ts'))).toMatch(
      /killSync:\s*\(request\)\s*=>\s*verifiedKillSync\(request,[\s\S]*?return deps\.killSync\(/,
    );
    expect(codeOnly(read('rapitas-frontend/scripts/dev-with-cache-check.js'))).toMatch(
      /killSync:\s*\(req\)\s*=>\s*vk\.verifiedKillSync\(req\)[\s\S]*?d\.killSync\(/,
    );
  });

  test('indirect cleanup uses the existing verified stop callers', () => {
    const agents = 'rapitas-backend/services/agents';
    const delegates: Array<[string, RegExp]> = [
      [`${agents}/agent-reap.ts`, /kill:\s*killProcessTreeSafely/],
      [`${agents}/gemini-cli-agent/stream-handler.ts`, /scheduleAgentReap\(/],
      [`${VERIFY}/runtime-smoke/app-launcher.ts`, /killProcessTreeSafely\(proc\.pid,/],
      [
        'rapitas-backend/utils/ai-client/aux-cli-cleanup.ts',
        /killProcessTreeSafely\(pid,\s*\{[^}]*rootIdentity/,
      ],
      [`${agents}/agent-worker/worker-shutdown.ts`, /cleanupZombieProcesses\(/],
    ];
    for (const [file, delegate] of delegates)
      expect(delegate.test(codeOnly(read(file)))).toBe(true);
  });

  test('no direct kill outside the allow-list', () => {
    const files = SCAN_DIRS.flatMap((d) => walk(join(ROOT, d), []));
    expect(files.length).toBeGreaterThan(500);
    const offenders: string[] = [];
    for (const file of files) {
      const r = rel(file);
      if (ALLOWED[r]) continue;
      for (const hit of findDirectKills(readFileSync(file, 'utf8')))
        offenders.push(`${r}:${hit.line} [${hit.kind}] ${hit.text}`);
    }
    expect(offenders).toEqual([]);
  });

  test('every kill path in the research table imports the shared kill', () => {
    const SHARED =
      /process-kill\/verified-kill|process-kill\/(index|kill-command-audit|phase-residue-sweep)|dev-owner\.cjs|from '\.\.\/process-kill'/;
    const PATHS = [
      'rapitas-backend/services/agents/agent-process-tracker.ts', // B1, B2
      'rapitas-backend/services/agents/claude-code/agent-core.ts', // B3
      'rapitas-backend/services/agents/claude-code/idle-monitor.ts', // B4
      'rapitas-backend/services/agents/codex-cli-agent/index.ts', // B5
      'rapitas-backend/services/agents/gemini-cli-agent/process-manager.ts', // B6
      'rapitas-backend/services/agents/providers/claude-code-provider.ts', // B7
      'rapitas-backend/services/agents/providers/gemini-cli-agent.ts', // B8
      'rapitas-backend/services/agents/verification/verify-command-runner.ts', // B9
      'rapitas-backend/services/agents/verification/runtime-smoke/runtime-process-stop.ts', // B10
      'rapitas-backend/scripts/dev/port-utils.ts', // B11 (B12 start.ts delegates to it)
      'rapitas-desktop/scripts/dev.js', // D1-D8
      'rapitas-desktop/scripts/dev-stack/port-kill.cjs', // D1-D8, from dev.js
      'rapitas-desktop/scripts/dev-stack/port-free.cjs', // D1-D8, from dev.js
      'rapitas-desktop/scripts/dev-stack/ghost-socket.cjs', // D1-D8, from dev.js
      'rapitas-desktop/scripts/dev-stack/stray-bun.cjs', // D1-D8, from dev.js
      'rapitas-desktop/scripts/dev-stack/stray-helpers.cjs', // D1-D8, from dev.js
      'rapitas-desktop/scripts/dev-stack/pid-files.cjs', // D1-D8, from dev.js
      'rapitas-desktop/scripts/dev-stack/lifecycle/shutdown.cjs', // D1-D8, from dev.js
      'rapitas-desktop/scripts/dev-established-cleanup.cjs', // D9
      'rapitas-desktop/scripts/build-all.js', // D10
      'scripts/browser-e2e/processes.cjs', // S1
      'scripts/run-checked.cjs', // S2
      'rapitas-frontend/scripts/dev-with-cache-check.js', // owner-exit cleanup
      'rapitas-backend/services/system/owner-watch.ts', // owner-exit cleanup
      'rapitas-backend/services/agents/process-kill/phase-residue-sweep.ts', // residue sweep
    ];
    const missing = PATHS.filter((p) => !SHARED.test(readFileSync(join(ROOT, p), 'utf8')));
    expect(missing).toEqual([]);
    expect(readFileSync(join(ROOT, 'rapitas-backend/scripts/start.ts'), 'utf8')).toMatch(
      /from '\.\/dev\/port-utils'/,
    );
  });

  test('the shared spawn entry records every child’s exact identity right after spawn', () => {
    expect(spawnEntryRecordsIdentity(readFileSync(join(ROOT, PRIORITY_FILE), 'utf8'))).toBe(true);
    // Self-test: removing the record from spawnLowPriorityUntracked turns it red.
    const stripped = readFileSync(join(ROOT, PRIORITY_FILE), 'utf8').replace(
      /recordSpawnIdentity\(child/g,
      'noop(child',
    );
    expect(spawnEntryRecordsIdentity(stripped)).toBe(false);
  });

  test('the processes B3-B9 and Playwright kill are started through that entry', () => {
    // file -> how the killed child is spawned. A direct child_process spawn of
    // these would carry no identity, so their kills could never verify a PID.
    const SPAWNERS: Array<[string, RegExp]> = [
      [
        'rapitas-backend/services/agents/claude-code/claude-execution-runner.ts',
        /spawnLowPriority\(/,
      ],
      ['rapitas-backend/services/agents/codex-cli-agent/process-runner.ts', /spawnLowPriority\(/],
      ['rapitas-backend/services/agents/gemini-cli-agent/process-manager.ts', /spawnLowPriority\(/],
      ['rapitas-backend/services/agents/providers/gemini-cli-runner.ts', /spawnLowPriority\(/],
      ['rapitas-backend/services/agents/verification/quiet-verification.ts', /spawnLowPriority/],
      [
        'rapitas-backend/services/agents/verification/runtime-smoke/playwright-worker-client.ts',
        /spawnLowPriorityUntracked\(/,
      ],
    ];
    for (const [file, call] of SPAWNERS) {
      expect(`${file}: ${call.test(readFileSync(join(ROOT, file), 'utf8'))}`).toBe(`${file}: true`);
    }
    expect(
      readFileSync(
        join(ROOT, 'rapitas-backend/services/agents/verification/verify-command-runner.ts'),
        'utf8',
      ),
    ).toMatch(/spawn = spawnQuiet/);
  });

  test('only the four backend-stopping paths may ask to stop the backend', () => {
    const files = SCAN_DIRS.flatMap((d) => walk(join(ROOT, d), [])).map(rel);
    const users = files.filter((r) =>
      /allow-verified-own-backend|ALLOW_OWN_BACKEND/.test(readFileSync(join(ROOT, r), 'utf8')),
    );
    expect(users.sort()).toEqual([...BACKEND_POLICY_USERS].sort());
    expect(
      findBackendPolicyMisuse(
        'const x = { source: "agent-core", backendPolicy: "allow-verified-own-backend" };',
        'rapitas-backend/services/agents/claude-code/agent-core.ts',
      ),
    ).toBe(true);
    expect(
      findBackendPolicyMisuse(
        'const x = 1;',
        'rapitas-backend/services/agents/claude-code/agent-core.ts',
      ),
    ).toBe(false);
  });

  test('the scanner catches a direct kill and ignores comments, handles and signal 0', () => {
    const hits = findDirectKills(
      [
        'execSync(`taskkill /F /T /PID ${pid}`);',
        "  spawnSync({ cmd: ['kill', '-9', String(pid)] });",
        "process.kill(pid, 'SIGKILL');",
        '$p.Kill()',
        '// taskkill /F in a comment',
        ' * Stop-Process in a doc comment',
        "this.process.kill('SIGTERM');",
        'process.kill(pid, 0);',
      ].join('\n'),
    );
    expect(hits.map((h) => h.line)).toEqual([1, 2, 3, 4]);
  });
});
