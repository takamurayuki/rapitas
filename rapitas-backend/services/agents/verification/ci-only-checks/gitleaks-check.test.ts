/**
 * gitleaks-check — version pin, both scans and the verdict (task 1686).
 *
 * Real temporary git repositories with a fake gitleaks runner, so the git side
 * (diff base, added lines, untracked files) is measured without the binary.
 * Cases that need the real binary live in ci-only-checks.self-verify.test.ts.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeCatalogRepo, type CatalogRepo } from '../check-catalog/catalog-repo.fixture';
import type { CmdResult } from '../verify-command-runner';
import { gitleaksCheck, GITLEAKS_VERSION, type GitleaksRun } from './gitleaks-check';

setDefaultTimeout(120_000);

let repo: CatalogRepo | null = null;
afterEach(() => {
  repo?.cleanup();
  repo = null;
});

const WORKFLOW = { '.github/workflows/gitleaks.yml': 'name: Gitleaks\n' };

/** Base on `develop`, changes on a feature branch — otherwise the base is HEAD. */
function featureRepo(base: Record<string, string> = {}): CatalogRepo {
  const r = makeCatalogRepo({ ...WORKFLOW, ...base }, { withScripts: false });
  r.git('config', 'core.autocrlf', 'false');
  r.git('branch', '-M', 'develop');
  r.git('checkout', '-q', '-b', 'feature');
  return r;
}

const ok = (over: Partial<CmdResult> = {}): CmdResult => ({
  code: 0,
  stdout: '',
  stderr: '',
  ...over,
});

interface Call {
  args: string[];
  cwd: string;
  /** Contents of the scanned directory at call time (`dir` scans only). */
  staged: Record<string, string>;
}

type Scan = { code?: number; findings?: object[]; raw?: string; failure?: CmdResult['failure'] };

function fakeGitleaks(scans: { git?: Scan; dir?: Scan; version?: string } = {}) {
  const calls: Call[] = [];
  const run: GitleaksRun = async (args, cwd) => {
    const staged: Record<string, string> = {};
    if (args[0] === 'dir') {
      for (const f of readdirSync(cwd, { recursive: true }) as string[]) {
        try {
          staged[f.replace(/\\/g, '/')] = readFileSync(join(cwd, f), 'utf8');
        } catch {
          /* a directory */
        }
      }
    }
    calls.push({ args, cwd, staged });
    if (args[0] === 'version') return ok({ stdout: `${scans.version ?? GITLEAKS_VERSION}\n` });
    const scan = (args[0] === 'git' ? scans.git : scans.dir) ?? {};
    const report = args[args.indexOf('--report-path') + 1]!;
    writeFileSync(report, scan.raw ?? JSON.stringify(scan.findings ?? []));
    return ok({ code: scan.code ?? 0, ...(scan.failure ? { failure: scan.failure } : {}) });
  };
  return { calls, run };
}

const FINDING = {
  RuleID: 'generic-api-key',
  File: 'src/a.ts',
  StartLine: 3,
  Commit: 'abcdef0123456789',
  Secret: 'HIDDEN',
  Match: 'HIDDEN',
};

describe('gitleaksCheck applicability and version', () => {
  test('a repository without the CI workflow gets no check', async () => {
    repo = makeCatalogRepo({}, { withScripts: false });
    const { calls, run } = fakeGitleaks();
    expect(await gitleaksCheck(repo.dir, null, { run })).toBeNull();
    expect(calls).toHaveLength(0);
  });

  test('a missing binary or another version is "not executed", never a pass count', async () => {
    repo = featureRepo();
    repo.write('src/a.ts', 'export const a = 1;\n');
    const missing: GitleaksRun = async () => ok({ code: 1, failure: 'spawn' });
    const throws: GitleaksRun = async () => {
      throw new Error('boom');
    };
    for (const run of [missing, throws, fakeGitleaks({ version: '8.18.0' }).run]) {
      const check = await gitleaksCheck(repo.dir, null, { run });
      expect(check).toMatchObject({ ran: false, ok: true, errorCount: 0, notExecuted: true });
      expect(check?.details).toContain(GITLEAKS_VERSION);
    }
  });

  test('a `v` prefix on the version is accepted', async () => {
    repo = featureRepo();
    const { run } = fakeGitleaks({ version: `v${GITLEAKS_VERSION}` });
    expect(await gitleaksCheck(repo.dir, null, { run })).toMatchObject({ ran: true, ok: true });
  });
});

describe('gitleaksCheck scans', () => {
  test('the commit scan covers base..HEAD with the flags CI uses', async () => {
    repo = featureRepo();
    const base = repo.git('rev-parse', 'HEAD').trim();
    repo.write('src/a.ts', 'export const a = 1;\n');
    repo.commit('add a');
    const { calls, run } = fakeGitleaks();
    const check = await gitleaksCheck(repo.dir, null, { run });
    expect(check).toMatchObject({ name: 'gitleaks', ran: true, ok: true });
    expect(check?.details).toMatch(/所要 \d+ ms/);
    const git = calls.find((c) => c.args[0] === 'git')!;
    expect(git.args).toContain(`--log-opts=--no-merges --first-parent ${base}..HEAD`);
    expect(git.args).toContain('--redact');
    expect(git.args.at(-1)).toBe(repo.dir);
    // Nothing uncommitted: no directory scan.
    expect(calls.some((c) => c.args[0] === 'dir')).toBe(false);
  });

  test('uncommitted additions and untracked files are staged at their real lines', async () => {
    repo = featureRepo({ 'src/old.ts': 'const one = 1;\nconst two = 2;\n' });
    repo.write('src/old.ts', 'const one = 1;\nconst two = 2;\nconst added = 3;\n');
    repo.write('src/日本語 name.ts', 'const untracked = true;\n');
    const { calls, run } = fakeGitleaks();
    await gitleaksCheck(repo.dir, null, { run });
    const dir = calls.find((c) => c.args[0] === 'dir')!;
    expect(dir.staged['src/old.ts']).toBe('\n\nconst added = 3;');
    expect(dir.staged['src/日本語 name.ts']).toBe('const untracked = true;\n');
    expect(dir.args).toContain('--gitleaks-ignore-path');
    expect(dir.args).not.toContain('--config');
    expect(existsSync(dir.cwd)).toBe(false);
  });

  test('a repository config is passed to the directory scan', async () => {
    repo = featureRepo({ '.gitleaks.toml': '[extend]\nuseDefault = true\n' });
    repo.write('src/a.ts', 'export const a = 1;\n');
    const { calls, run } = fakeGitleaks();
    await gitleaksCheck(repo.dir, null, { run });
    const dir = calls.find((c) => c.args[0] === 'dir')!;
    expect(dir.args[dir.args.indexOf('--config') + 1]).toBe(join(repo.dir, '.gitleaks.toml'));
  });

  test('without a base branch the commit range is reported as unscanned', async () => {
    repo = makeCatalogRepo(WORKFLOW, { withScripts: false });
    repo.git('branch', '-M', 'trunk');
    const { calls, run } = fakeGitleaks();
    const check = await gitleaksCheck(repo.dir, null, { run });
    expect(check?.details).toContain('コミット範囲は未走査');
    expect(calls.some((c) => c.args[0] === 'git')).toBe(false);
  });
});

describe('gitleaksCheck verdict', () => {
  const seed = () => {
    const r = featureRepo();
    r.write('src/a.ts', 'export const a = 1;\n');
    return r;
  };

  test('a finding fails, naming file, line, rule and commit but never the value', async () => {
    repo = seed();
    const { run } = fakeGitleaks({ git: { code: 2, findings: [FINDING] } });
    const check = await gitleaksCheck(repo.dir, null, { run });
    expect(check).toMatchObject({ ran: true, ok: false, errorCount: 1 });
    expect(check?.failureFiles).toEqual(['src/a.ts']);
    expect(check?.details).toContain('src/a.ts:3 generic-api-key (abcdef01)');
    expect(JSON.stringify(check)).not.toContain('HIDDEN');
  });

  test('exit 2 with an empty report still fails', async () => {
    repo = seed();
    const { run } = fakeGitleaks({ dir: { code: 2 } });
    expect(await gitleaksCheck(repo.dir, null, { run })).toMatchObject({
      ok: false,
      errorCount: 1,
    });
  });

  test('a finding wins over the other scan failing', async () => {
    repo = seed();
    const { run } = fakeGitleaks({
      git: { code: 1 },
      dir: { code: 2, findings: [{ ...FINDING, Commit: '' }] },
    });
    const check = await gitleaksCheck(repo.dir, null, { run });
    expect(check).toMatchObject({ ran: true, ok: false, errorCount: 1 });
    expect(check?.details).not.toContain('(');
  });

  test('a commit finding survives the uncommitted-diff read failing afterwards', async () => {
    repo = seed();
    const r = repo;
    const { run: base } = fakeGitleaks({ git: { code: 2, findings: [FINDING] } });
    const run: GitleaksRun = async (args, cwd) => {
      const res = await base(args, cwd);
      // A broken HEAD makes the following `git diff HEAD` fail.
      if (args[0] === 'git') writeFileSync(join(r.dir, '.git', 'HEAD'), 'broken\n');
      return res;
    };
    const check = await gitleaksCheck(r.dir, null, { run });
    expect(check).toMatchObject({ ran: true, ok: false, errorCount: 1 });
    expect(check?.notExecuted).toBeUndefined();
    expect(check?.details).toContain('src/a.ts:3 generic-api-key');
    expect(check?.details).toContain('未コミット分');
  });

  test('an abnormal exit, a timeout or an unreadable report is "not executed"', async () => {
    repo = seed();
    for (const dir of [
      { code: 1 },
      { code: 124, failure: 'timeout' as const },
      { code: 0, raw: 'not json' },
      { code: 2, raw: '{}' },
    ]) {
      const { calls, run } = fakeGitleaks({ dir });
      const check = await gitleaksCheck(repo.dir, null, { run });
      expect(check).toMatchObject({ ran: false, ok: true, notExecuted: true });
      // Temporary directories are removed even when the run failed.
      const scan = calls.find((c) => c.args[0] === 'dir')!;
      expect(existsSync(scan.cwd)).toBe(false);
      expect(existsSync(scan.args[scan.args.indexOf('--report-path') + 1]!)).toBe(false);
    }
  });
});
