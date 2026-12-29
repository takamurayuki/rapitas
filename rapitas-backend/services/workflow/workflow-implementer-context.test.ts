/**
 * workflow-implementer-context.test — buildTddProtocolSection
 *
 * Covers the TDD-adoption scope decision (bug-fix / feature / trivial) and
 * the RED/GREEN protocol text injected for each, in both languages. The rest
 * of buildImplementerContext is DB-backed and covered indirectly elsewhere;
 * this function was extracted specifically to be testable in isolation.
 */
import { describe, expect, mock, test } from 'bun:test';
import {
  buildDependencyChangeGuidance,
  buildImplementerContext,
  buildPrismaOperationGuidance,
  buildPlanSection,
  buildTddProtocolSection,
} from './workflow-implementer-context';

// TempoRaid task 1403 (2026-11-23) asked twice whether its plan was the saved
// approved version; the prompt now says so right under the plan heading.
describe('buildPlanSection', () => {
  test('puts the saved-version identity between the heading and the plan', () => {
    const plan = '# 計画\n\n- [ ] 一つ目\n';
    const section = buildPlanSection('## 実装計画', plan, 'ja');
    const heading = section.indexOf('## 実装計画');
    const identity = section.indexOf('保存されている承認済み');
    const body = section.indexOf('# 計画');
    expect(heading).toBeGreaterThanOrEqual(0);
    expect(identity).toBeGreaterThan(heading);
    expect(body).toBeGreaterThan(identity);
  });
});

describe('buildDependencyChangeGuidance', () => {
  test('ja: forbids install/add in any shape and says to record the package in verify', () => {
    const g = buildDependencyChangeGuidance('ja');
    for (const w of ['pnpm add', 'package.json', 'ls node_modules/.bin', 'verify']) {
      expect(g).toContain(w);
    }
    expect(g).toContain('何もインストールされません');
  });

  test('en: same guidance in English', () => {
    const g = buildDependencyChangeGuidance('en');
    expect(g).toContain('rejected in any shape');
    expect(g).toContain('record its name, version, and why it is needed');
  });
});

describe('buildPrismaOperationGuidance', () => {
  test('ja: conditional on a hook refusal, names all three operations and leaves applying to the user', () => {
    const g = buildPrismaOperationGuidance('ja');
    for (const w of [
      '拒否',
      'generate',
      'db push',
      'migrate',
      'prisma validate',
      'schema.prisma',
      'verify',
      'ユーザー',
      '対象プロジェクト',
    ]) {
      expect(g).toContain(w);
    }
    // AGENTS.md: the Prisma schema is not edited inside a worktree.
    expect(g).not.toContain('手書き');
  });

  test('en: same guidance in English', () => {
    const g = buildPrismaOperationGuidance('en');
    for (const w of [
      'rejects',
      'generate',
      'db push',
      'migrate',
      'prisma validate',
      'schema.prisma',
      'verify',
      'the user',
      'project own rules',
    ]) {
      expect(g).toContain(w);
    }
    expect(g).not.toContain('by hand');
  });

  // Task 2274: task 2225 was never told that the generator scripts are the allowed route.
  test.each([
    ['ja', '場合'],
    ['en', 'If the target repository has'],
  ] as const)(
    '%s: init SQL regeneration is conditional on the generator scripts',
    (language, condition) => {
      const g = buildPrismaOperationGuidance(language);
      const line = g.split('\n').find((l) => l.includes('generate-sqlite-init-sql.cjs')) ?? '';
      expect(line).toContain(condition);
      for (const w of [
        'node scripts/generate-sqlite-init-sql.cjs',
        'node scripts/generate-postgres-init-sql.cjs',
        'rapitas-backend',
        'db:prepare:*',
        'verify',
      ]) {
        expect(line).toContain(w);
      }
    },
  );
});

describe('buildImplementerContext', () => {
  // The assembler reads memory, pitfalls, metrics etc. from the database; stub those
  // layers so the test only observes how the prompt is put together.
  const savedFiles: Record<string, string | null> = {};
  mock.module('./workflow-file-utils', () => ({
    readWorkflowFile: async (_taskId: number, fileType: string) => savedFiles[fileType] ?? null,
  }));
  mock.module('./workflow-memory-context', () => ({ buildMemoryContext: async () => '' }));
  mock.module('./workflow-pitfall-context', () => ({ buildKnownPitfallsSection: async () => '' }));
  mock.module('./workflow-hypothesis-context', () => ({ buildHypothesisContext: async () => '' }));
  mock.module('./workflow-case-context', () => ({ buildCaseContext: async () => '' }));
  mock.module('./workflow-goal-anchor', () => ({ buildGoalAnchor: async () => '' }));
  mock.module('./workflow-context-metrics', () => ({ recordContextMetrics: async () => {} }));
  mock.module('./workflow-context-snapshot', () => ({
    snapshotSection: async (_t: number, _k: string, build: () => Promise<string>) => build(),
  }));
  mock.module('./learning/repair-risk-tactic-section', () => ({
    buildRepairRiskTacticSection: async () => '',
  }));
  mock.module('./phase-critic', () => ({ buildCriticLessonsSection: async () => '' }));
  // The only transition rows the assembler sees: a question-budget stop, when a test sets one.
  let stopRow: { cause: string; metadata: string } | null = null;
  mock.module('../../config/database', () => ({
    prisma: {
      workflowTransition: {
        // A chosen mock or visual direction is a different row: this suite has none.
        findFirst: async (a: { where: { cause?: string } }) =>
          /_chosen$/.test(a.where.cause ?? '') ? null : stopRow,
        findMany: async () => [],
      },
    },
    ensureDatabaseConnection: async () => {},
  }));

  // Task 1537 lost the refused question and the work so far when it blocked.
  test.each([
    ['ja', '確認できませんでした'],
    ['en', 'could not be checked'],
  ] as const)(
    'hands a question-limit stop record to the resumed implementer (%s)',
    async (language, unknownText) => {
      const texts = { leadWithPlan: 'LEAD', leadNoPlan: 'LEAD', constraints: 'C' };
      const build = () =>
        buildImplementerContext(
          987654321,
          { title: 'docs', description: null },
          language,
          'lightweight',
          'INFO',
          texts as never,
          'Q',
          'S',
        );
      const stop = (status: string, files: string[]) => ({
        cause: 'plan_question_budget_exhausted',
        metadata: JSON.stringify({
          axis: 'agent',
          pendingQuestion: 'PR の作成経路を記録しますか',
          implementationChanges: { status, files, totalFiles: files.length, worktreePath: null },
        }),
      });
      try {
        stopRow = stop('listed', ['services/pr-origin.ts']);
        const listed = await build();
        expect(listed).toContain('PR の作成経路を記録しますか');
        expect(listed).toContain('services/pr-origin.ts');
        stopRow = stop('unknown', []);
        expect(await build()).toContain(unknownText);
      } finally {
        stopRow = null;
      }
    },
  );

  // Task 1581: the retried run was not told which files conflicted.
  test.each([
    ['ja', '取り込みの競合の解消'],
    ['en', 'resolve the base-merge conflict'],
  ] as const)('hands the conflicted files to the resumed implementer (%s)', async (lang, title) => {
    const texts = { leadWithPlan: 'LEAD', leadNoPlan: 'LEAD', constraints: 'C' };
    stopRow = {
      cause: 'task_retried',
      metadata: JSON.stringify({
        from: 'blocked',
        conflictReentry: { baseBranch: 'develop', files: ['services/a.ts', 'docs/競合 b.md'] },
      }),
    };
    try {
      const ctx = await buildImplementerContext(
        987654321,
        { title: 'docs', description: null },
        lang,
        'lightweight',
        'INFO',
        texts as never,
        'Q',
        'S',
      );
      for (const w of [title, 'services/a.ts', 'docs/競合 b.md', 'git merge origin/develop']) {
        expect(ctx).toContain(w);
      }
    } finally {
      stopRow = null;
    }
  });

  // Task 2059: the instruction has to reach the role that writes the question.
  test.each(['ja', 'en'] as const)(
    'tells the implementer about criteriaChanges (%s)',
    async (lang) => {
      const task = { title: 'docs', description: null };
      const { buildRoleTexts } = await import('./workflow-role-prompts');
      const roleTexts = buildRoleTexts(987654321, task, lang);
      const ctx = await buildImplementerContext(
        987654321,
        task,
        lang,
        'lightweight',
        'INFO',
        roleTexts.implementer,
        roleTexts.questionFormat,
        'S',
      );
      expect(ctx).toContain('"criteriaChanges"');
    },
  );

  test.each(['ja', 'en'] as const)(
    'includes the prisma guidance block for %s',
    async (language) => {
      const texts = { leadWithPlan: 'LEAD', leadNoPlan: 'LEAD', constraints: 'C' };
      const ctx = await buildImplementerContext(
        987654321,
        { title: 'docs', description: null },
        language,
        'lightweight',
        'INFO',
        texts as never,
        'Q',
        'S',
      );
      expect(ctx).toContain(buildPrismaOperationGuidance(language));
      expect(ctx.indexOf(buildDependencyChangeGuidance(language))).toBeLessThan(
        ctx.indexOf(buildPrismaOperationGuidance(language)),
      );
    },
  );

  test.each(['ja', 'en'] as const)(
    'carries the test list rule into the implementer prompt (%s)',
    async (language) => {
      const texts = { leadWithPlan: 'LEAD', leadNoPlan: 'LEAD', constraints: 'C' };
      const ctx = await buildImplementerContext(
        987654321,
        { title: '新しいエクスポートAPIエンドポイントを追加する', description: null },
        language,
        'lightweight',
        'INFO',
        texts as never,
        'Q',
        'S',
      );
      const section = await buildTddProtocolSection(
        '新しいエクスポートAPIエンドポイントを追加する',
        language,
      );
      expect(section).toContain('sqlite-compat-tests.txt');
      expect(ctx).toContain(section);
    },
  );

  // CLAUDE.md no longer @-imports ICON_POLICY.md; this injection is how the implementer finds it.
  test.each([
    ['plan touches lucide in a .tsx', '- `src/components/A.tsx` に lucide の Bug を追加', true],
    ['plan has a .tsx but no icon wording', '- `src/components/A.tsx` の余白を直す', false],
  ] as const)('ICON_POLICY.md pointer when %s', async (_name, plan, expected) => {
    savedFiles.plan = plan;
    try {
      const texts = { leadWithPlan: 'LEAD', leadNoPlan: 'LEAD', constraints: 'C', planHeader: 'P' };
      const ctx = await buildImplementerContext(
        987654321,
        { title: 'ui', description: null },
        'ja',
        'standard',
        'INFO',
        texts as never,
        'Q',
        'S',
      );
      expect(ctx.includes('.claude/ICON_POLICY.md')).toBe(expected);
    } finally {
      delete savedFiles.plan;
    }
  });
});

describe('buildTddProtocolSection', () => {
  test.each(['ja', 'en'] as const)(
    'returns the bug-fix protocol (RED/GREEN + must-fail-without-diff check) for %s',
    async (language) => {
      const section = await buildTddProtocolSection(
        'ログイン後にクラッシュするバグを修正する',
        language,
      );
      expect(section).not.toBe('');
      expect(section).toContain(language === 'ja' ? 'バグ修正の必須手順' : 'Bug-fix protocol');
      expect(section).toContain(language === 'ja' ? 'RED' : 'RED');
      expect(section).toContain(language === 'ja' ? 'GREEN' : 'GREEN');
      expect(section).toContain(
        language === 'ja'
          ? '本差分のソース変更なしでは実際に失敗する'
          : "genuinely fails without this diff's source changes",
      );
    },
  );

  test.each(['ja', 'en'] as const)(
    'returns the general TDD protocol (acceptance-criteria framed, not defect-framed) for a feature task in %s',
    async (language) => {
      const section = await buildTddProtocolSection(
        '新しいエクスポートAPIエンドポイントを追加する',
        language,
      );
      expect(section).not.toBe('');
      expect(section).toContain(language === 'ja' ? 'TDDの必須手順' : 'TDD protocol');
      expect(section).not.toContain(language === 'ja' ? '不具合を再現' : 'reproduces the defect');
      expect(section).toContain(
        language === 'ja'
          ? '本差分のソース変更なしでは実際に失敗する'
          : "genuinely fails without this diff's source changes",
      );
    },
  );

  // PRs #1998 / #1999: unlisted new tests were only caught by CI. SQLite is decided
  // first because jobs running the other manifests never generate that client.
  test.each([
    ['ja', 'bug-fix', 'ログイン後にクラッシュするバグを修正する'],
    ['en', 'bug-fix', 'ログイン後にクラッシュするバグを修正する'],
    ['ja', 'feature', '新しいエクスポートAPIエンドポイントを追加する'],
    ['en', 'feature', '新しいエクスポートAPIエンドポイントを追加する'],
  ] as const)('states where to list a new test (%s, %s)', async (language, kind, taskText) => {
    const section = await buildTddProtocolSection(taskText, language);
    const headings = {
      ja: { 'bug-fix': 'バグ修正の必須手順', feature: 'TDDの必須手順' },
      en: { 'bug-fix': 'Bug-fix protocol', feature: 'TDD protocol' },
    };
    expect(section).toContain(headings[language][kind]);
    expect(section).toContain(language === 'ja' ? '上から順に判定する' : 'Decide top-down');
    expect(section).toContain('`rapitas-backend/scripts/check-unlisted-tests.ts`');
    expect(section).toContain('generated/prisma-sqlite');
    const sqlite = section.indexOf('sqlite-compat-tests.txt');
    const route = section.indexOf('route-regression-tests.txt');
    const gate = section.indexOf('ci-gate-tests.txt');
    expect(sqlite).toBeGreaterThanOrEqual(0);
    expect(route).toBeGreaterThan(sqlite);
    expect(gate).toBeGreaterThan(route);
    expect(section).toContain(
      language === 'ja' ? 'だけに載せる' : '`sqlite-compat-tests.txt` only',
    );
    // A second heading would split the block out of its prompt-part bucket.
    expect(section.match(/^## /gm)).toHaveLength(1);
  });

  // An empty task text is not "trivial", so it still gets the protocol and the rule.
  test.each(['', '  \n '])('keeps the test list rule for a blank task text %j', async (blank) => {
    for (const language of ['ja', 'en'] as const) {
      const section = await buildTddProtocolSection(blank, language);
      expect(section).toContain('sqlite-compat-tests.txt');
      expect(section).toContain('ci-gate-tests.txt');
    }
  });

  test.each(['ja', 'en'] as const)('returns empty for a docs-only task in %s', async (language) => {
    const section = await buildTddProtocolSection('READMEのみ更新する', language);
    expect(section).toBe('');
  });

  test.each(['ja', 'en'] as const)(
    'returns empty for a dependency-bump-only task in %s',
    async (language) => {
      const section = await buildTddProtocolSection('依存関係のバージョンを更新のみ', language);
      expect(section).toBe('');
    },
  );
});
