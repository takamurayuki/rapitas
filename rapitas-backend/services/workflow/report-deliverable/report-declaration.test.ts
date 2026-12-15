/**
 * report-declaration.test
 *
 * What counts as a declared report task, what its diff verdict is, and the
 * parts that only read the declaration: the no-change proof, the verification
 * fingerprint and the agent directive (task 1866).
 */
import { afterAll, beforeAll, describe, expect, mock, setDefaultTimeout, test } from 'bun:test';
import {
  createPrismaMock,
  databaseModuleFactory,
  prismaModelMock,
} from '../../../tests/helpers/mock-database';
import {
  makeCatalogRepo,
  type CatalogRepo,
} from '../../agents/verification/check-catalog/catalog-repo.fixture';

type Row = {
  deliverable?: string | null;
  parentId?: number | null;
  theme?: { defaultBranch: string };
};
const rows = new Map<number, Row>();
const findUnique = mock(async (args: { where: { id: number } }) => {
  const row = rows.get(args.where.id);
  return row
    ? { title: 'T', description: null, acceptanceCriteria: null, theme: null, ...row }
    : null;
});

mock.module('../../../config/logger', () => ({
  logger: { info() {}, warn() {}, error() {}, debug() {}, child: () => ({}) },
  createLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
  getBackendLogFilePath: () => 'backend-test.log',
}));
mock.module('../../../config/database', () =>
  databaseModuleFactory(
    createPrismaMock({
      task: prismaModelMock({ findUnique }),
      agentExecutionConfig: prismaModelMock(),
      workflowRoleConfig: prismaModelMock({
        findFirst: mock(async () => ({ isEnabled: true, systemPromptKey: null })),
      }),
      aIAgentConfig: prismaModelMock({
        findUnique: mock(async () => ({ id: 5, agentType: 'claude-code', name: 'Claude Code' })),
      }),
    }),
  ),
);
const realFiles = { ...(await import('../workflow-file-utils')) };
mock.module('../workflow-file-utils', () => ({
  ...realFiles,
  resolveWorkflowDir: async () => ({ path: 'unused' }),
  readWorkflowFile: async () => null,
}));
mock.module('../role-recommender', () => ({
  recommendAgentForRole: async () => ({ agentConfigId: 5 }),
}));

const { judgeReportDeclaration, readReportDeclared, resolveReportVerdict, reportViolationCheck } =
  await import('./report-declaration');
const { noChangeChecks } = await import('../../agents/verification/check-catalog/no-change-checks');
const { buildCacheInputs, computeVerificationCacheKey } = await import('../verification-cache-key');
const { prepareAgentAndPrompt } = await import('../workflow-orchestrator-agent-prep');
const { applyPlanModeDirective } = await import('../workflow-mode-directives');

setDefaultTimeout(60_000);

let clean: CatalogRepo;
const makeRepo = () => makeCatalogRepo({ '.gitignore': '.wf-*\n' }, { withScripts: false });
beforeAll(() => {
  clean = makeRepo();
});
afterAll(() => clean.cleanup());

const declared = async () => true;
const silent = async () => ({ code: 0, stdout: '' });

/** Runs one case against a repository of its own. */
async function withRepo<T>(run: (repo: CatalogRepo) => Promise<T>): Promise<T> {
  const repo = makeRepo();
  try {
    return await run(repo);
  } finally {
    repo.cleanup();
  }
}

describe('report-declaration', () => {
  const declaredFor = (own: Row, parent?: Row) => {
    const table: Record<number, Row> = { 1: own, ...(parent ? { 2: parent } : {}) };
    return readReportDeclared(1, async (id) => table[id] ?? null);
  };

  test('未設定は宣言なし', async () => {
    expect(await declaredFor({ deliverable: null, parentId: null })).toBe(false);
    expect(await readReportDeclared(1, async () => null)).toBe(false);
  });

  test.each(['decision', 'pr', 'note', ''])('report 以外は宣言なし: %p', async (value) => {
    expect(await declaredFor({ deliverable: value })).toBe(false);
  });

  test('親の report を引き継ぐ', async () => {
    expect(await declaredFor({ deliverable: null, parentId: 2 }, { deliverable: 'report' })).toBe(
      true,
    );
    expect(await declaredFor({ deliverable: 'report' })).toBe(true);
  });

  test('自分の値が親より優先', async () => {
    expect(await declaredFor({ deliverable: 'pr', parentId: 2 }, { deliverable: 'report' })).toBe(
      false,
    );
  });

  test.each(['REPORT', 'Report', ' report', 'ｒｅｐｏｒｔ'])(
    '表記の揺れは宣言なし: %p',
    async (value) => {
      expect(await declaredFor({ deliverable: value })).toBe(false);
    },
  );

  test.each([undefined, 0])('taskId なしは読まない: %p', async (taskId) => {
    const read = mock(async () => ({ deliverable: 'report' }));
    expect(await readReportDeclared(taskId, read)).toBe(false);
    expect(await resolveReportVerdict(taskId, clean.dir, 'develop')).toEqual({
      kind: 'not_declared',
    });
    expect(read).not.toHaveBeenCalled();
  });

  test('読み取り失敗は宣言なし', async () => {
    const read = async () => {
      throw new Error('db down');
    };
    expect(await readReportDeclared(1, read)).toBe(false);
    expect(
      await resolveReportVerdict(1, clean.dir, 'develop', {
        readDeclared: async () => {
          throw new Error('db down');
        },
      }),
    ).toEqual({ kind: 'not_declared' });
  });

  test('宣言なしと worktree なしは git を起動しない', async () => {
    const run = mock(silent);
    const verdict = await resolveReportVerdict(1, clean.dir, 'develop', {
      readDeclared: async () => false,
      run,
    });
    expect(verdict).toEqual({ kind: 'not_declared' });
    expect(await resolveReportVerdict(1, null, 'develop', { readDeclared: declared, run })).toEqual(
      {
        kind: 'not_declared',
      },
    );
    expect(run).not.toHaveBeenCalled();
  });

  test('4値の判定', () => {
    expect(judgeReportDeclaration(false, { state: 'changed', files: ['a'] })).toEqual({
      kind: 'not_declared',
    });
    expect(judgeReportDeclaration(true, { state: 'empty' })).toEqual({ kind: 'exempt' });
    expect(judgeReportDeclaration(true, { state: 'changed', files: ['a'] })).toEqual({
      kind: 'violation',
      files: ['a'],
    });
    expect(judgeReportDeclaration(true, { state: 'unknown' })).toEqual({ kind: 'unknown' });
  });

  test('差分0件は exempt', async () => {
    expect(await resolveReportVerdict(1, clean.dir, 'develop', { readDeclared: declared })).toEqual(
      { kind: 'exempt' },
    );
  });

  test('未追跡は violation（1件だけでも）', async () => {
    await withRepo(async (repo) => {
      repo.write('src/new.ts', 'export const a = 1;\n');
      expect(
        await resolveReportVerdict(1, repo.dir, 'develop', { readDeclared: declared }),
      ).toEqual({ kind: 'violation', files: ['src/new.ts'] });
    });
  });

  test('無視対象は数えない', async () => {
    await withRepo(async (repo) => {
      repo.write('.wf-ledger.md', 'notes\n');
      expect(
        await resolveReportVerdict(1, repo.dir, 'develop', { readDeclared: declared }),
      ).toEqual({ kind: 'exempt' });
    });
  });

  test('分岐点不明は unknown', async () => {
    await withRepo(async (repo) => {
      repo.git('branch', '-m', 'trunk');
      expect(
        await resolveReportVerdict(1, repo.dir, null, { readDeclared: declared, run: silent }),
      ).toEqual({ kind: 'unknown' });
    });
  });

  test.each([1, 124])('git 失敗は unknown: exit %p', async (code) => {
    const run = async () => ({ code, stdout: '' });
    expect(
      await resolveReportVerdict(1, clean.dir, 'develop', { readDeclared: declared, run }),
    ).toEqual({ kind: 'unknown' });
  });

  test('git の呼び出しが例外でも unknown', async () => {
    const run = async () => {
      throw new Error('spawn failed');
    };
    expect(
      await resolveReportVerdict(1, clean.dir, 'develop', { readDeclared: declared, run }),
    ).toEqual({ kind: 'unknown' });
  });

  test('節の verify.md でも証明が出る', async () => {
    const planContent = '## 変更予定ファイル\n\n- `verify.md`\n';
    const input = { allChanged: [], planContent, namedTests: ['a.test.ts'] };
    expect(await noChangeChecks(clean.dir, input)).toEqual([]);
    const proofs = await noChangeChecks(clean.dir, { ...input, reportDeclared: true });
    expect(proofs.map((c) => [c.name, c.ran, c.ok])).toEqual([
      ['no-change', true, true],
      ['no-change-no-named-tests', true, true],
    ]);
    expect(proofs[0]!.details).toContain('deliverable=report');
  });

  test('宣言があっても差分があれば証明は出ない', async () => {
    const input = { allChanged: ['a.ts'], planContent: null, namedTests: [], reportDeclared: true };
    expect(await noChangeChecks(clean.dir, input)).toEqual([]);
    const printing = async () => ({ code: 0, stdout: 'a.ts\n' });
    expect(await noChangeChecks(clean.dir, { ...input, allChanged: [] }, printing)).toEqual([]);
  });

  test('不合格の検査は no-change を ok:false で出す', () => {
    const check = reportViolationCheck(['a.ts', 'b.ts']);
    expect(check).toMatchObject({ name: 'no-change', ran: true, ok: false, errorCount: 2 });
    expect(check.details).toStartWith('deliverable=report but the repository changed:');
    expect(check.details).toContain('b.ts');
  });

  test('宣言で指紋が変わる', async () => {
    rows.set(11, { deliverable: 'pr' });
    const before = await buildCacheInputs(11, clean.dir);
    rows.set(11, { deliverable: 'report' });
    const after = await buildCacheInputs(11, clean.dir);
    expect(after.reportDeclared).toBe(true);
    expect(await computeVerificationCacheKey(after)).not.toBe(
      await computeVerificationCacheKey(before),
    );
  });

  test('宣言なしの指紋は不変', async () => {
    rows.set(12, { deliverable: null });
    const inputs = await buildCacheInputs(12, clean.dir);
    expect('reportDeclared' in inputs).toBe(false);
    expect(await computeVerificationCacheKey({ ...inputs, reportDeclared: false })).toBe(
      await computeVerificationCacheKey(inputs),
    );
  });

  test.each(['implementer', 'verifier'] as const)('報告タスクの指示が付く: %s', async (role) => {
    rows.set(13, { deliverable: 'report' });
    rows.set(14, { deliverable: 'pr' });
    const transition = { role, outputFile: 'verify', nextStatus: 'in_progress' } as never;
    const promptOf = async (taskId: number) => {
      const result = await prepareAgentAndPrompt(taskId, transition, 'plan_approved');
      if (result.done) throw new Error('unexpected early return');
      return result.systemPromptContent;
    };
    const report = await promptOf(13);
    expect(report).toContain('成果物は報告');
    expect(report).toContain('{"ran":false,"failed":0,"passed":null}');
    expect(await promptOf(14)).toBe(applyPlanModeDirective(role, '', false));
  });

  // The implementer-run and self-check routes pass no base: it must be the theme's
  // branch, the same one verification and the completion gate are given.
  test('分岐元の省略はテーマの分岐元で判定する', async () => {
    await withRepo(async (repo) => {
      repo.git('checkout', '-q', '-b', 'release');
      repo.write('src/released.ts', 'export const r = 1;\n');
      repo.commit('ahead of develop');
      repo.git('checkout', '-q', '-b', 'work');
      rows.set(15, { deliverable: 'report', theme: { defaultBranch: 'release' } });
      expect(await resolveReportVerdict(15, repo.dir)).toEqual({ kind: 'exempt' });
      expect(await resolveReportVerdict(15, repo.dir, 'develop')).toEqual({
        kind: 'violation',
        files: ['src/released.ts'],
      });
    });
  });

  test('調査役と計画役の指示は宣言があっても変わらない', () => {
    for (const role of ['researcher', 'planner']) {
      expect(applyPlanModeDirective(role, 'BASE', true, { reportDeliverable: true })).toBe('BASE');
    }
  });
});
