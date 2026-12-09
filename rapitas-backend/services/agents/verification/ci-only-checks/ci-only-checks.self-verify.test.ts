/**
 * ci-only-checks — through runAutomatedVerification (task 1686)
 *
 * Runs the real verifier on temporary repositories. "Before this change" is the
 * same result with the two new checks removed. Cases needing the pinned
 * gitleaks binary are skipped (not passed) when the host has none. The parent
 * DATABASE_URL is a disposable value and no case opens a database.
 */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, spyOn, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { computeOverallOk, runAutomatedVerification } from '../automated-verifier';
import { makeCatalogRepo, type CatalogRepo } from '../check-catalog/catalog-repo.fixture';
import type { VerificationCheck, VerificationResult } from '../verification-check-types';
import { renderVerificationMarkdown } from '../verification-report';
import { GITLEAKS_VERSION, gitleaksRunner } from './gitleaks-check';
import { runCiOnlyChecks } from './index';

setDefaultTimeout(180_000);

const version = spawnSync('gitleaks', ['version'], { encoding: 'utf8' });
const hasPinnedGitleaks = version.stdout?.trim().replace(/^v/, '') === GITLEAKS_VERSION;

const KEYS = ['RAPITAS_VERIFY_TESTS', 'DATABASE_URL'] as const;
let saved: Record<string, string | undefined> = {};
let repo: CatalogRepo | null = null;

beforeEach(() => {
  saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  delete process.env.RAPITAS_VERIFY_TESTS;
  process.env.DATABASE_URL = 'file:./disposable-1686.db';
});
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  repo?.cleanup();
  repo = null;
});

/** Base on `develop`, work on a feature branch — otherwise the diff base is HEAD. */
function featureRepo(base: Record<string, string>): CatalogRepo {
  const r = makeCatalogRepo(base, { withScripts: false });
  r.git('branch', '-M', 'develop');
  r.git('checkout', '-q', '-b', 'feature');
  return r;
}

const WORKFLOW = { '.github/workflows/gitleaks.yml': 'name: Gitleaks\n' };

const find = (result: VerificationResult, name: string): VerificationCheck =>
  result.checks.find((c) => c.name === name)!;

/** The verdict the verifier gave before task 1686: without the two new checks. */
const verdictBefore = (result: VerificationResult) =>
  computeOverallOk(
    result.checks.filter((c) => c.name !== 'gitleaks' && c.name !== 'sqlite-compat'),
  );

/**
 * A credential-shaped line that gitleaks' generic-api-key rule matches. Built
 * from pieces at run time so no file of this repository holds the value.
 */
function leakingTestFile(): string {
  const value = ['q7Zf', '2mXw', '9LpR', 'v4Kt', '8BnY', 'h6Dc', '1sGj', '5TaQ'].join('');
  const name = ['api', 'Key'].join('_');
  return `const ${name} = "${value}";\nexport default ${name};\n`;
}

describe('SQLite compatible tests through the self-verifier', () => {
  test('a listed test failing only under the CI env fails the run', async () => {
    repo = featureRepo({
      'rapitas-backend/package.json': '{"name":"x","scripts":{"test":"bun test"}}\n',
      'rapitas-backend/scripts/sqlite-compat-tests.txt': 'services/env.test.ts\n',
    });
    repo.write(
      'rapitas-backend/services/env.test.ts',
      [
        "import { expect, test } from 'bun:test';",
        "test('db url', () => {",
        "  expect(process.env.DATABASE_URL).not.toBe('file:./rapitas-ci.db');",
        '});',
        '',
      ].join('\n'),
    );
    const result = await runAutomatedVerification(repo.dir);
    expect(find(result, 'test')).toMatchObject({ ran: true, ok: true });
    const sqlite = find(result, 'sqlite-compat');
    expect(sqlite).toMatchObject({ ran: true, ok: false, errorCount: 1 });
    expect(sqlite.failureFiles).toEqual(['rapitas-backend/services/env.test.ts']);
    expect(sqlite.fixHint).toContain('rapitas-ci.db');
    expect(result.ok).toBe(false);
    expect(result.summary).toContain('sqlite-compat=NG(1)');
    expect(verdictBefore(result)).toBe(true);
    console.log(`[1686 timing] sqlite-compat (1 file): ${sqlite.details.split('\n')[0]}`);
  });
});

describe('secret scanning without a usable binary', () => {
  test('passes, but says "not executed" in the summary and the report', async () => {
    const spy = spyOn(gitleaksRunner, 'run').mockResolvedValue({
      code: 1,
      stdout: '',
      stderr: '',
      failure: 'spawn',
    });
    try {
      repo = featureRepo(WORKFLOW);
      repo.write('src/a.ts', 'export const a = 1;\n');
      const result = await runAutomatedVerification(repo.dir);
      expect(result.ok).toBe(true);
      expect(result.summary).toContain('gitleaks=CIで実行');
      expect(find(result, 'gitleaks')).toMatchObject({ ran: false, notExecuted: true });
      expect(renderVerificationMarkdown(result)).toMatch(
        /- gitleaks: ➖ CI で実行（.*起動できません/,
      );
    } finally {
      spy.mockRestore();
    }
  });

  test('with nothing listed changed, the SQLite check runs no test', async () => {
    repo = featureRepo({
      ...WORKFLOW,
      'rapitas-backend/scripts/sqlite-compat-tests.txt': 'services/env.test.ts\n',
    });
    repo.write('src/a.ts', 'export const a = 1;\n');
    const started = Date.now();
    const checks = await runCiOnlyChecks(repo.dir, ['src/a.ts']);
    console.log(`[1686 timing] added cost, no SQLite target: ${Date.now() - started} ms`);
    expect(checks.map((c) => c.name)).toEqual(['gitleaks', 'sqlite-compat']);
    expect(checks[1]).toMatchObject({ ran: false, ok: true });
  });

  test('a repository without either CI definition gets neither check', async () => {
    repo = featureRepo({});
    repo.write('src/a.ts', 'export const a = 1;\n');
    const names = (await runAutomatedVerification(repo.dir)).checks.map((c) => c.name);
    expect(names).not.toContain('gitleaks');
    expect(names).not.toContain('sqlite-compat');
  });
});

describe(`secret scanning with gitleaks ${GITLEAKS_VERSION}`, () => {
  const real = test.skipIf(!hasPinnedGitleaks);

  const expectLeak = async (r: CatalogRepo) => {
    const result = await runAutomatedVerification(r.dir);
    const check = find(result, 'gitleaks');
    expect(check).toMatchObject({ ran: true, ok: false });
    expect(check.details).toContain('generic-api-key');
    expect(result.ok).toBe(false);
    expect(verdictBefore(result)).toBe(true);
    console.log(`[1686 timing] gitleaks: ${check.details.split('\n')[1]}`);
  };

  real('a committed fake value fails the run', async () => {
    repo = featureRepo(WORKFLOW);
    repo.write('src/leak.test.ts', leakingTestFile());
    repo.commit('add');
    await expectLeak(repo);
  });

  real('a value added and later removed still fails', async () => {
    repo = featureRepo(WORKFLOW);
    repo.write('src/leak.test.ts', leakingTestFile());
    repo.commit('add');
    unlinkSync(join(repo.dir, 'src/leak.test.ts'));
    repo.commit('remove');
    await expectLeak(repo);
  });

  real('an untracked or uncommitted value fails', async () => {
    repo = featureRepo({ ...WORKFLOW, 'src/tracked.test.ts': 'export {};\n' });
    repo.write('src/untracked.test.ts', leakingTestFile());
    await expectLeak(repo);
    unlinkSync(join(repo.dir, 'src/untracked.test.ts'));
    repo.write('src/tracked.test.ts', leakingTestFile());
    await expectLeak(repo);
  });
});
