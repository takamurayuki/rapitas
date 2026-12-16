/**
 * auto-merge-env-failure-signatures
 *
 * Pure detection of known environmental CI failures (failures that say nothing
 * about the PR's code) from a failed job's log. NOT responsible for fetching
 * logs or re-running anything — auto-merge-env-rerun owns that.
 *
 * Add a signature by appending one entry to ENV_FAILURE_SIGNATURES.
 */

/** One known environmental failure and how to recognise it in a job log. */
export interface EnvFailureSignature {
  /** Stable identifier recorded in the transition metadata. */
  id: string;
  /** Whether the given `gh run view --log-failed` output shows this failure. */
  matches: (log: string) => boolean;
}

/**
 * Lines of `gh run view --log-failed` look like `<job>\t<step>\t<time> <text>`.
 * Returns the text of the lines whose step column equals `step`.
 */
function linesOfStep(log: string, step: string): string[] {
  // Real workflows suffix the step with a parenthesised platform, e.g.
  // "Install system dependencies (Ubuntu)" (tauri-build.yml), so accept the
  // bare name or the name followed only by a "(...)" suffix — never a looser
  // substring, which would also match unrelated steps.
  const stepName = new RegExp(`^${step.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\s*\\(.*\\))?$`);
  const out: string[] = [];
  for (const raw of log.split('\n')) {
    const cols = raw.split('\t');
    if (cols.length >= 3 && stepName.test(cols[1].trim())) out.push(cols.slice(2).join('\t'));
  }
  return out;
}

/**
 * apt-get timing out while installing system dependencies (2026-11-24, PRs
 * #1711/#1712/#1715): the step's own retry gave up and the step was killed by
 * `timeout` (exit code 124). All three conditions must hold on the same step.
 */
const APT_INSTALL_TIMEOUT: EnvFailureSignature = {
  id: 'apt-install-timeout',
  matches: (log) => {
    const lines = linesOfStep(log, 'Install system dependencies');
    return (
      lines.some((l) => l.includes('apt-get install failed after')) &&
      // \b-style guard so "exit code 1240" does not count.
      lines.some((l) => /exit code 124(?!\d)/.test(l))
    );
  },
};

/**
 * `bun install --frozen-lockfile` failing to unpack a package tarball (PR
 * #2122, 2026-12-16): a registry/network flake, not a lockfile problem. Scoped
 * to the Backend step by decision; Frontend/Desktop use pnpm, whose messages
 * differ. A lockfile-drift error in the same step is the PR's own fault and
 * must not match.
 */
const FROZEN_INSTALL_TARBALL_EXTRACT: EnvFailureSignature = {
  id: 'frozen-install-tarball-extract',
  // NOTE: the dash in the step name is an em dash (U+2014), as in test-lint.yml.
  matches: (log) =>
    linesOfStep(log, 'Backend \u2014 frozen install').some((l) =>
      l.includes('error: Fail extracting tarball'),
    ),
};

const IDLE_TEST_NAME = 'a command that keeps printing is not stopped by the idle limit';

/**
 * The root-script idle test failing alone on the Windows runner (PR #2114,
 * 2026-12-16): it depends on wall-clock timing and flakes on slow machines.
 * Only a run where exactly one test failed AND it is that test counts; the
 * count is read from `ℹ fail N` (spec) or `# fail N` (TAP). If either cannot
 * be read the signature does not match, so the failure goes to ci_repair.
 * NOTE: renaming the test disables this signature (safe side: ci_repair).
 */
const ROOT_SCRIPT_IDLE_TEST_FLAKE: EnvFailureSignature = {
  id: 'root-script-idle-test-flake',
  matches: (log) => {
    // Exact Windows step: a Linux/macOS step or the bare name must not match.
    const lines = linesOfStep(log, 'Test the root script tools (Windows)').map((l) =>
      l.replace(/^\S+\s/, '').trim(),
    );
    const failing: string[] = [];
    const counts: string[] = [];
    for (const l of lines) {
      const f = /^(?:\u2716 |not ok \d+ - )(.+)$/.exec(l);
      // "failing tests:" is the spec reporter's summary header, not a test.
      if (f && f[1] !== 'failing tests:') {
        failing.push(f[1].replace(/\s*\(\d+(?:\.\d+)?ms\)$/, ''));
      }
      const c = /^(?:\u2139|#) fail (\d+)$/.exec(l);
      if (c) counts.push(c[1]);
    }
    // Every reported failure must be exactly the idle test and every fail
    // count must be 1: a second run or another failing test means a real
    // problem, so anything unreadable or mixed falls through to ci_repair.
    return (
      failing.length > 0 &&
      failing.every((n) => n === IDLE_TEST_NAME) &&
      counts.length > 0 &&
      counts.every((n) => n === '1')
    );
  },
};

/** Known environmental failure signatures; extend by appending. */
export const ENV_FAILURE_SIGNATURES: EnvFailureSignature[] = [
  APT_INSTALL_TIMEOUT,
  FROZEN_INSTALL_TARBALL_EXTRACT,
  ROOT_SCRIPT_IDLE_TEST_FLAKE,
];

/**
 * Find the first known signature that the log matches.
 *
 * @param log - Failed-job log text. / 失敗ジョブのログ
 * @param signatures - Signatures to try (defaults to the built-in list). / 印の一覧
 * @returns The matching signature, or null (empty log included). / 当たった印
 */
export function matchEnvFailureSignature(
  log: string,
  signatures: EnvFailureSignature[] = ENV_FAILURE_SIGNATURES,
): EnvFailureSignature | null {
  if (!log.trim()) return null;
  return signatures.find((s) => s.matches(log)) ?? null;
}
