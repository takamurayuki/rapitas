import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  findRelatedTestFiles,
  buildScopedTestCommands,
  findMissingMappedTests,
} from '../../services/agents/verification/related-tests';
import { annotateTestCheck } from '../../services/agents/verification/test-check-notes';
import { triagedTestCheck } from '../../services/agents/verification/verifier-project-test-triaged';
import { testProject } from '../../services/agents/verification/verifier-project-typecheck-test';

// Task 1935: a change under file-save/ must pull in the 1654 end-to-end test, which
// shares no basename with the changed file and so was never selected by convention.
describe('related test map (task 1935)', () => {
  const E2E = 'routes/workflow/workflow-auto-commit.stages.test.ts';
  const SRC = 'routes/workflow/handlers/file-save/some-step.ts';
  let root: string;
  const originalEnv = process.env.RAPITAS_VERIFY_TESTS;

  const put = (rel: string) => {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), '');
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'related-map-'));
    delete process.env.RAPITAS_VERIFY_TESTS;
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    if (originalEnv === undefined) delete process.env.RAPITAS_VERIFY_TESTS;
    else process.env.RAPITAS_VERIFY_TESTS = originalEnv;
  });

  test('mapped test is selected for a file-save source change', () => {
    put(SRC);
    put(E2E);
    expect(findRelatedTestFiles(root, [SRC])).toEqual([E2E]);
  });

  test('unmapped change keeps the previous selection', () => {
    put('src/foo.ts');
    put('src/foo.test.ts');
    put(E2E);
    expect(findRelatedTestFiles(root, ['src/foo.ts'])).toEqual(['src/foo.test.ts']);
    expect(findMissingMappedTests(root, root, ['src/foo.ts'])).toEqual([]);
  });

  test('missing mapped test is reported and not failed', () => {
    put(SRC);
    expect(findRelatedTestFiles(root, [SRC])).toEqual([]);
    expect(findMissingMappedTests(root, root, [SRC])).toEqual([E2E]);
  });

  test('test selected by both rules runs once', () => {
    // The same-directory convention and the map both name this file.
    const both = 'routes/workflow/handlers/file-save/some-step.test.ts';
    put(SRC);
    put(both);
    put(E2E);
    expect(findRelatedTestFiles(root, [SRC])).toEqual([E2E, both].sort());
  });

  test('map entry equal to a convention hit is not duplicated', () => {
    // E2E sits next to a source named like it, so convention selects it too.
    const src = 'routes/workflow/workflow-auto-commit.stages.ts';
    put(src);
    put(E2E);
    const found = findRelatedTestFiles(root, [src, SRC]);
    expect(found.filter((f) => f === E2E)).toHaveLength(1);
  });

  test('empty change list selects nothing', () => {
    put(E2E);
    expect(findRelatedTestFiles(root, [])).toEqual([]);
    expect(findMissingMappedTests(root, root, [])).toEqual([]);
  });

  test('test-only change ignores the map', () => {
    const t = 'routes/workflow/handlers/file-save/x.test.ts';
    put(E2E);
    put(t);
    expect(findRelatedTestFiles(root, [t])).toEqual([]);
    expect(findMissingMappedTests(root, root, [t])).toEqual([]);
  });

  test('backslash paths match the map prefix', () => {
    put(SRC);
    put(E2E);
    const win = SRC.replace(/\//g, '\\');
    expect(findRelatedTestFiles(root, [win])).toEqual([E2E]);
  });

  // Entry: verifier-project-test-triaged.ts re-runs the related files one by one after a failed bulk run.
  test('findRelatedTestFiles includes mapped tests', async () => {
    put(SRC);
    put(E2E);
    const measured: string[] = [];
    const check = await triagedTestCheck(
      {
        projectRoot: root,
        workdir: root,
        relFiles: [SRC],
        commands: ['bun test --isolate x'],
        failures: ['bulk failed'],
        triageOpts: {
          measureFileFn: async (file) => {
            measured.push(file);
            return { failed: false };
          },
        },
      },
      (c) => c,
    );
    expect(check).not.toBeNull();
    expect(measured).toEqual([E2E]);
  });

  test('buildScopedTestCommands includes the 1654 end-to-end test for file-save changes', () => {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'bun test' } }));
    writeFileSync(join(root, 'bun.lock'), '');
    put(SRC);
    put(E2E);
    const result = buildScopedTestCommands(root, root, [SRC]);
    expect(result).not.toBeNull();
    const joined = result!.join('\n');
    expect(joined).toContain(E2E);
    expect(joined.split(E2E).length - 1).toBe(1);
  });

  test('missing mapped test appears in the test check details', () => {
    const check = { name: 'test', ran: true, ok: true, errorCount: 0, details: 'passed' };
    const noted = annotateTestCheck(check, [], [], () => false, [], [E2E]);
    expect(noted.ok).toBe(true);
    expect(noted.errorCount).toBe(0);
    expect(noted.details).toContain(E2E);
    expect(annotateTestCheck(check, [], [], () => false)).toBe(check);
  });

  // Entry: testProject -> annotateTestCheck. Only the mapped test is missing, so no command runs.
  test('missing mapped test appears in the test check details via testProject', async () => {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'bun test' } }));
    writeFileSync(join(root, 'bun.lock'), '');
    put(SRC);
    const check = await testProject(root, root, [SRC], {
      skipTriage: true,
      run: () => {
        throw new Error('no command should run');
      },
    });
    expect(check).not.toBeNull();
    expect(check!.ok).toBe(true);
    expect(check!.errorCount).toBe(0);
    expect(check!.details).toContain(E2E);
  });

  test('testProject still returns null when nothing is in scope and nothing is missing', async () => {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'bun test' } }));
    writeFileSync(join(root, 'bun.lock'), '');
    put('src/foo.ts');
    expect(await testProject(root, root, ['src/foo.ts'], { skipTriage: true })).toBeNull();
  });
});
