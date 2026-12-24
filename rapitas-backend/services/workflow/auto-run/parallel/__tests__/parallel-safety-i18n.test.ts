/**
 * parallel-safety-i18n.test
 *
 * Generated message bundles (messages/ja.json, en.json) are rebuilt from the
 * fragments when a branch takes in the base, so sharing only them does not make
 * a pair wait (task 2293). Imports only exports that predate the change, so the
 * scene tests fail by assertion, not by load error, on the old code.
 */
import { describe, test, expect } from 'bun:test';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { PrismaClient } from '../../../../../generated/prisma-postgres';
import {
  blockingConflictProneHits,
  collectPlanFiles,
  judgePair,
  overlappingEntries,
  type PairSide,
} from '../parallel-safety-rules';
import { findImportRelation } from '../import-relation';
import { buildParallelFilter } from '../parallel-filter';

const JA = 'rapitas-frontend/messages/ja.json';
const EN = 'rapitas-frontend/messages/en.json';
const FRAG_A = 'rapitas-frontend/messages/fragments/ja/a.json';
const FRAG_B = 'rapitas-frontend/messages/fragments/ja/b.json';
const LOCK = 'rapitas-frontend/pnpm-lock.yaml';
const CORE = 'rapitas-backend/prisma/schema/core.prisma';
const SYSTEM = 'rapitas-backend/prisma/schema/system.prisma';

const plan = (...files: string[]) =>
  `## 変更予定ファイル\n${files.map((f) => `- \`${f}\``).join('\n')}`;
const side = (taskId: number, files: string[]): PairSide => ({
  taskId,
  plan: plan(...files),
  description: null,
});

/** Judge both orders; the pair rules must not depend on who is the candidate. */
function bothOrders(a: string[], b: string[]) {
  return [
    [a, b],
    [b, a],
  ].map(([x, y]) => {
    const sx = collectPlanFiles(plan(...x!));
    const sy = collectPlanFiles(plan(...y!));
    return {
      prone: blockingConflictProneHits(sx, sy).map((h) => h.file),
      overlap: overlappingEntries(sx, sy),
      verdict: judgePair(side(20, x!), side(10, y!), {
        requirePlans: true,
        tableLinked: false,
        incompleteTaskIds: new Set(),
        isBroadDirectory: (d) => d.startsWith('rapitas-frontend/messages/fragments/'),
      }),
    };
  });
}

describe('generated message bundles in the pair rules', () => {
  test('scene 1: different fragments run together', () => {
    for (const r of bothOrders([JA, EN, FRAG_A], [JA, EN, FRAG_B])) {
      expect(r.prone).toEqual([]);
      expect(r.overlap).toEqual([]);
      expect(r.verdict).toEqual({ ok: true });
    }
  });

  test('scene 2: the same fragment waits', () => {
    for (const r of bothOrders([JA, EN, FRAG_A], [JA, EN, FRAG_A])) {
      expect(r.prone).toEqual([]);
      expect(r.overlap).toEqual([FRAG_A]);
      expect(r.verdict).toMatchObject({ ok: false, reason: 'file_overlap' });
    }
  });

  test('scene 3: bundles only run together', () => {
    for (const r of bothOrders([JA, EN], [JA, EN])) {
      expect(r.prone).toEqual([]);
      expect(r.overlap).toEqual([]);
      // Also the "nothing left after exclusion" row: not treated as a missing plan.
      expect(r.verdict).toEqual({ ok: true });
    }
  });

  test('scene 4: lockfile stays refused', () => {
    for (const r of bothOrders([LOCK], [LOCK])) {
      expect(r.prone).toContain(LOCK);
      expect(r.overlap).toEqual([LOCK]);
      expect(r.verdict).toMatchObject({ ok: false, reason: 'conflict_prone_file' });
    }
  });

  test('scene 5: schema stays refused', () => {
    for (const r of bothOrders([CORE], [SYSTEM])) {
      expect(r.prone.length).toBe(2);
      expect(r.overlap).toEqual([]);
      expect(r.verdict).toMatchObject({ ok: false, reason: 'conflict_prone_file' });
    }
  });

  test('look-alike paths are still compared', () => {
    for (const file of [
      'rapitas-frontend/messages/fr.json',
      'rapitas-frontend/messages/fragments/ja.json',
      'rapitas-frontend/src/messages/ja.json',
    ]) {
      for (const r of bothOrders([file], [file])) {
        expect(r.overlap).toEqual([file]);
        expect(r.verdict).toMatchObject({ ok: false, reason: 'file_overlap' });
      }
    }
  });

  test('every spelling of a bundle path is excluded', () => {
    for (const file of [
      JA,
      'messages/ja.json',
      'messages/en.json',
      './rapitas-frontend/messages/en.json',
      'rapitas-frontend\\messages\\ja.json',
    ]) {
      for (const r of bothOrders([file], [file])) {
        expect(r.prone).toEqual([]);
        expect(r.overlap).toEqual([]);
        expect(r.verdict).toEqual({ ok: true });
      }
    }
  });

  test('a fragment pattern still overlaps', () => {
    // Built directly: a bullet-list plan does not yield `**` patterns.
    const pattern = {
      files: [],
      patterns: ['rapitas-frontend/messages/fragments/ja/**'],
      ignoredPatterns: [],
    };
    const files = { files: [JA, FRAG_A], patterns: [], ignoredPatterns: [] };
    expect(overlappingEntries(pattern, files)).toEqual([FRAG_A]);
    expect(overlappingEntries(files, pattern)).toEqual([FRAG_A]);
  });
});

describe('generated message bundles in the import relation', () => {
  test('importing a bundle is no relation', async () => {
    const TEST_FILE = 'rapitas-frontend/tests/a.test.ts';
    const read = async () =>
      "import ja from '../messages/ja.json';\nimport a from '../messages/fragments/ja/a.json';";
    expect(await findImportRelation('/repo', [TEST_FILE], [JA], read)).toBeNull();
    expect(await findImportRelation('/repo', [JA], [TEST_FILE], read)).toBeNull();
    expect(await findImportRelation('/repo', [TEST_FILE], [JA, FRAG_A], read)).toEqual({
      from: TEST_FILE,
      to: FRAG_A,
    });
  });

  /**
   * Run the production filter with its default import check: the candidate plans
   * a test importing `imported`, the running task plans that file.
   */
  async function filterImporterOf(imported: string) {
    const cwd = await mkdtemp(path.join(tmpdir(), 'parallel-i18n-'));
    try {
      const testFile = 'rapitas-frontend/tests/a.test.ts';
      await mkdir(path.dirname(path.join(cwd, imported)), { recursive: true });
      await mkdir(path.join(cwd, 'rapitas-frontend/tests'), { recursive: true });
      await writeFile(path.join(cwd, imported), '{}');
      const spec = path.posix.relative(path.posix.dirname(testFile), imported);
      await writeFile(path.join(cwd, testFile), `import data from '${spec}';\n`);
      const plans: Record<number, string> = { 20: plan(testFile), 10: plan(imported) };
      const prisma = {
        task: { findUnique: async () => null, findMany: async () => [] },
      } as unknown as PrismaClient;
      const filter = buildParallelFilter(prisma, [{ taskId: 10, sameTheme: true }], cwd, {
        readPlan: async (id) => plans[id] ?? null,
      });
      return await filter({ id: 20 } as Parameters<typeof filter>[0]);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }

  test('the filter admits a test that imports ja.json', async () => {
    expect(await filterImporterOf(JA)).toEqual({ ok: true });
  });

  test.each([FRAG_A, 'rapitas-frontend/messages/fr.json'])(
    'the filter still refuses a test that imports %s',
    async (imported) => {
      expect(await filterImporterOf(imported)).toMatchObject({
        ok: false,
        reason: 'import_relation',
      });
    },
  );
});
