/**
 * automated-verifier.test
 *
 * Unit tests for the verifier's pure output parsers (eslint JSON error count,
 * tsc error file extraction), the overall verdict and check merging. The
 * markdown renderer and the task gates live in the .report and .task-gates
 * test files.
 */
import { describe, it, expect } from 'bun:test';
import {
  parseEslintErrorCount,
  parseTscErrorFiles,
  generatedSyncCheck,
  computeOverallOk,
  mergeChecks,
  type VerificationCheck,
} from './automated-verifier';

describe('computeOverallOk', () => {
  const check = (name: VerificationCheck['name'], ok: boolean): VerificationCheck => ({
    name,
    ran: true,
    ok,
    errorCount: ok ? 0 : 1,
    details: `${name}: ${ok ? 'ok' : 'NG'}`,
  });

  // Pins the advisory exclusion (task 617 premortem 1): dropping 'acceptance'
  // from the exclusion list turns it into a hard gate and makes this RED.
  it('stays ok when only the advisory acceptance check fails', () => {
    const checks = [
      check('lint', true),
      check('typecheck', true),
      check('test', true),
      check('acceptance', false),
    ];
    expect(computeOverallOk(checks)).toBe(true);
  });

  it('stays ok when only the advisory scope check fails', () => {
    expect(computeOverallOk([check('lint', true), check('scope', false)])).toBe(true);
  });

  it('fails when a correctness check fails, regardless of advisory results', () => {
    expect(computeOverallOk([check('lint', false), check('acceptance', true)])).toBe(false);
    expect(computeOverallOk([check('test', false), check('scope', false)])).toBe(false);
  });

  // Pins schema-change as a HARD gate (task 892) — unlike scope/acceptance,
  // it must NOT be added to the advisory exclusion list. A future edit that
  // excludes it would make this RED.
  it('fails when schema-change is NG, even with all other checks ok', () => {
    const checks = [
      check('lint', true),
      check('typecheck', true),
      check('test', true),
      check('schema-change', false),
    ];
    expect(computeOverallOk(checks)).toBe(false);
  });
});

describe('generatedSyncCheck', () => {
  it('returns null when no prisma schema file changed', () => {
    expect(generatedSyncCheck(['rapitas-backend/services/foo.ts'])).toBeNull();
    // schema.desktop is a generated OUTPUT, not a source schema — no trigger.
    expect(generatedSyncCheck(['rapitas-backend/prisma/schema.desktop/agents.prisma'])).toBeNull();
  });

  it('fails when a schema changes without both regenerated artifacts', () => {
    const onlySchema = generatedSyncCheck(['rapitas-backend/prisma/schema/agents.prisma']);
    expect(onlySchema?.ok).toBe(false);
    expect(onlySchema?.details).toContain('db:prepare:sqlite');

    const missingInitSql = generatedSyncCheck([
      'rapitas-backend/prisma/schema/agents.prisma',
      'rapitas-backend/prisma/schema.desktop/agents.prisma',
    ]);
    expect(missingInitSql?.ok).toBe(false);
  });

  it('passes when the schema change ships with both regenerated artifacts', () => {
    const check = generatedSyncCheck([
      'rapitas-backend/prisma/schema/agents.prisma',
      'rapitas-backend/prisma/schema.desktop/agents.prisma',
      'rapitas-backend/src/generated/sqlite-init-sql.ts',
    ]);
    expect(check?.ok).toBe(true);
  });

  it('normalizes Windows path separators before matching', () => {
    const check = generatedSyncCheck([
      'rapitas-backend\\prisma\\schema\\agents.prisma',
      'rapitas-backend\\prisma\\schema.desktop\\agents.prisma',
      'rapitas-backend\\src\\generated\\sqlite-init-sql.ts',
    ]);
    expect(check?.ok).toBe(true);
  });
});

describe('parseEslintErrorCount', () => {
  it('sums errorCount across files, ignoring warnings', () => {
    const json = JSON.stringify([
      { filePath: 'a.ts', errorCount: 2, warningCount: 5 },
      { filePath: 'b.ts', errorCount: 1, warningCount: 0 },
      { filePath: 'c.ts', errorCount: 0, warningCount: 3 },
    ]);
    expect(parseEslintErrorCount(json)).toEqual({ ok: true, errorCount: 3 });
  });

  it('reports ok with 0 errors for a clean run', () => {
    expect(parseEslintErrorCount('[]')).toEqual({ ok: true, errorCount: 0 });
  });

  it('flags non-JSON output as a failed run (eslint crashed)', () => {
    expect(parseEslintErrorCount('Oops: cannot find config').ok).toBe(false);
  });
});

describe('parseTscErrorFiles', () => {
  it('extracts file paths from tsc error lines and normalizes slashes', () => {
    const out = [
      'src/foo.ts(12,5): error TS2322: Type X is not assignable to Y.',
      'src\\bar.tsx(3,1): error TS2304: Cannot find name Z.',
      'src/foo.ts(40,2): error TS2345: Argument error.',
      'note: some non-error line',
      "src/baz.ts(1,1): warning TS6133: 'x' is declared but never used.", // not an error
    ].join('\n');
    expect(parseTscErrorFiles(out)).toEqual(['src/foo.ts', 'src/bar.tsx', 'src/foo.ts']);
  });

  it('returns empty for clean output', () => {
    expect(parseTscErrorFiles('')).toEqual([]);
  });
});

// Task 659: a triage that came back null (baseline comparison indeterminate)
// yields an ok:true part carrying `indeterminate`; merging must keep the gate
// open, carry the unattributed files, and STILL fail on a genuine failure.
describe('mergeChecks — indeterminate triage (task 659)', () => {
  const indeterminatePart: VerificationCheck = {
    name: 'test',
    ran: true,
    ok: true,
    errorCount: 0,
    details: '1 test command(s) failed, but the baseline comparison was indeterminate',
    indeterminate: true,
    indeterminateFailures: ['a.test.ts'],
  };
  const passingPart: VerificationCheck = {
    name: 'test',
    ran: true,
    ok: true,
    errorCount: 0,
    details: '2 test command(s): passed',
  };
  const failingPart: VerificationCheck = {
    name: 'test',
    ran: true,
    ok: false,
    errorCount: 1,
    details: 'bun test --isolate b.test.ts failed',
  };

  it('keeps the merged test check ok and carries the unattributed files', () => {
    const merged = mergeChecks('test', [indeterminatePart, passingPart]);
    expect(merged.ok).toBe(true);
    expect(merged.errorCount).toBe(0);
    expect(merged.indeterminate).toBe(true);
    expect(merged.indeterminateFailures).toEqual(['a.test.ts']);
    expect(merged.unverifiable).toBeUndefined();
  });

  it('still fails when another project part has a genuine new failure', () => {
    const merged = mergeChecks('test', [indeterminatePart, failingPart]);
    expect(merged.ok).toBe(false);
    expect(merged.errorCount).toBe(1);
    expect(merged.indeterminateFailures).toEqual(['a.test.ts']);
    expect(merged.details).toContain('b.test.ts failed');
  });

  it('omits the indeterminate fields when no part is indeterminate', () => {
    const merged = mergeChecks('test', [passingPart, failingPart]);
    expect(merged.indeterminate).toBeUndefined();
    expect(merged.indeterminateFailures).toBeUndefined();
  });

  it('does not let an indeterminate test check hide a real lint failure in computeOverallOk', () => {
    const lintFail: VerificationCheck = {
      name: 'lint',
      ran: true,
      ok: false,
      errorCount: 2,
      details: 'eslint: 2 errors',
    };
    expect(computeOverallOk([mergeChecks('test', [indeterminatePart]), lintFail])).toBe(false);
    expect(computeOverallOk([mergeChecks('test', [indeterminatePart])])).toBe(true);
  });
});

describe('testProject keeps the measured passedCount on the triage path (task 1542, D6)', () => {
  it('a run whose only failures are pre-existing stays ok and still carries passedCount', async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import('fs');
    const { tmpdir } = await import('os');
    const { join } = await import('path');
    const { spyOn } = await import('bun:test');
    const related = await import('./related-tests');
    const triage = await import('./test-triage');
    const { testProject } = await import('./automated-verifier');
    const dir = mkdtempSync(join(tmpdir(), 'rapitas-triage-passed-'));
    writeFileSync(
      join(dir, 'a.test.ts'),
      "import { test, expect } from 'bun:test';\n" +
        "test('passes', () => expect(1).toBe(1));\n" +
        "test('already red before this change', () => expect(1).toBe(2));\n",
    );
    const spies = [
      spyOn(related, 'buildScopedTestCommands').mockReturnValue(['bun test --isolate "a.test.ts"']),
      spyOn(related, 'findRelatedTestFiles').mockReturnValue([]),
      spyOn(triage, 'triageTestFailures').mockResolvedValue({
        preExisting: ['a.test.ts'],
        newFailures: [],
      }),
    ];
    try {
      const check = await testProject(dir, dir, ['a.test.ts']);
      expect(check).toMatchObject({ name: 'test', ran: true, ok: true, errorCount: 0 });
      expect(check?.passedCount).toBe(1);
    } finally {
      spies.forEach((s) => s.mockRestore());
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
