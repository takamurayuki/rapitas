/**
 * forbidden-change-plan-hold.test
 *
 * 2026-09-27: schema-change ゲートは `Task.forbiddenChangeOverride`(人間の
 * approve-plan のみが立てる)を必須とするため、plan がスキーマ変更を宣言している
 * タスクは実装を丸ごと払ったあとに verify で必ず拒否される(1100 は 41 ファイル、
 * 1103 は implement+verify を 1 周してから同じ壁)。plan_created の時点で保留し、
 * planner 1 回分の費用で同じ質問を人間に出せることを固定する。
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';

const noopLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../config/logger', () => ({
  createLogger: () => noopLogger,
  logger: noopLogger,
  getBackendLogFilePath: () => '/tmp/backend.log',
}));

let planContent: string | null = '';
let overrideFlag: boolean | null = false;
let planThrows = false;
const workflowFileFindFirstMock = mock(() => {
  if (planThrows) return Promise.reject(new Error('db down'));
  return Promise.resolve(planContent === null ? null : { content: planContent });
});
type DeclarationRow = { deliverable: string | null; parentId: number | null };
type FindArgs = { where: { id: number }; select: { deliverable?: boolean } };
let declarationRows: Record<number, DeclarationRow> = {};
let declarationThrows = false;
const taskFindUniqueMock = mock((args: FindArgs) => {
  // The declaration read is the one that selects `deliverable`.
  if (args.select.deliverable) {
    if (declarationThrows) return Promise.reject(new Error('db down'));
    return Promise.resolve(declarationRows[args.where.id] ?? null);
  }
  return Promise.resolve(overrideFlag === null ? null : { forbiddenChangeOverride: overrideFlag });
});

const mockPrisma = {
  workflowFile: { findFirst: workflowFileFindFirstMock },
  task: { findUnique: taskFindUniqueMock },
};
mock.module('../../config', () => ({ prisma: mockPrisma }));
mock.module('../../config/database', () => ({
  prisma: mockPrisma,
  ensureDatabaseConnection: () => Promise.resolve(),
}));

const { resolveForbiddenChangePlanHold, buildOverrideInstruction } =
  await import('./forbidden-change-plan-hold');

/** A plan whose changed-files section declares the given paths. */
function planWith(paths: string[]): string {
  return `# 計画\n\n## 変更予定ファイル\n\n${paths.map((p) => `- \`${p}\``).join('\n')}\n`;
}

const SCHEMA = 'rapitas-backend/prisma/schema/system.prisma';

beforeEach(() => {
  planContent = '';
  overrideFlag = false;
  planThrows = false;
  declarationRows = {};
  declarationThrows = false;
  workflowFileFindFirstMock.mockClear();
  taskFindUniqueMock.mockClear();
});

describe('resolveForbiddenChangePlanHold', () => {
  test('holds when the plan declares a Prisma schema file and no override exists', async () => {
    planContent = planWith([SCHEMA, 'rapitas-backend/services/x.ts']);

    const hold = await resolveForbiddenChangePlanHold(1103);

    expect(hold?.paths).toEqual([SCHEMA]);
    expect(hold?.instruction).toContain('overrideForbiddenChange');
    expect(hold?.instruction).toContain('1103');
  });

  test('does not hold once the human override is set', async () => {
    planContent = planWith([SCHEMA]);
    overrideFlag = true;

    expect(await resolveForbiddenChangePlanHold(1103)).toBeNull();
  });

  test('does not hold for a plan with no schema file', async () => {
    planContent = planWith([
      'rapitas-backend/services/workflow/workflow-runner.ts',
      'rapitas-frontend/src/app/page.tsx',
    ]);

    expect(await resolveForbiddenChangePlanHold(1109)).toBeNull();
  });

  test('ignores the GENERATED desktop schema — only source schema is the human gate', async () => {
    planContent = planWith(['rapitas-backend/prisma/schema.desktop/system.prisma']);

    expect(await resolveForbiddenChangePlanHold(1103)).toBeNull();
  });

  test.each([
    ['plan が無い', () => (planContent = null)],
    ['plan が空', () => (planContent = '')],
    ['plan 読み取りが失敗', () => (planThrows = true)],
    ['タスク行が読めない', () => (overrideFlag = null)],
  ])('情報が欠ける場合は保留しない(fail-open): %s', async (_label, arrange) => {
    planContent = planWith([SCHEMA]);
    arrange();

    expect(await resolveForbiddenChangePlanHold(1103)).toBeNull();
  });
});

describe('resolveForbiddenChangePlanHold: 宣言を先に見る (task 1601)', () => {
  const fence = (body: string) => ['', '```json:plan-declaration', body, '```', ''].join('\n');
  const declaring = (...files: string[]) => fence(JSON.stringify({ version: 1, files }));

  test('does not hold for a schema file the prose names but the declaration omits', async () => {
    planContent = planWith([SCHEMA]) + declaring('src/foo.ts');

    expect(await resolveForbiddenChangePlanHold(1601)).toBeNull();
  });

  test.each([
    SCHEMA,
    'rapitas-backend/prisma/schema/',
    'rapitas-backend/prisma/schema/**',
    'rapitas-backend\\prisma\\schema\\system.prisma',
  ])('holds for the declared schema path %s', async (file) => {
    planContent = planWith(['src/foo.ts']) + declaring(file);

    const hold = await resolveForbiddenChangePlanHold(1601);

    expect(hold?.paths).toHaveLength(1);
    expect(hold?.instruction).toContain('overrideForbiddenChange');
  });

  test('does not hold for a declared generated desktop schema', async () => {
    planContent = declaring('rapitas-backend/prisma/schema.desktop/system.prisma');

    expect(await resolveForbiddenChangePlanHold(1601)).toBeNull();
  });

  test.each([
    ['files が空', fence('{"version":1,"files":[]}')],
    ['JSON が壊れている', fence('{"version":1,"files":[')],
  ])('falls back to the prose when the declaration is unusable: %s', async (_label, broken) => {
    planContent = planWith([SCHEMA]) + broken;

    expect((await resolveForbiddenChangePlanHold(1601))?.paths).toEqual([SCHEMA]);
  });
});

describe('resolveForbiddenChangePlanHold: 宣言なしの引用 (task 1764)', () => {
  const background = (mention: string) => `## 背景\n\n${mention}\n\n${planWith(['src/foo.ts'])}`;

  test('does not hold for a line-numbered citation outside the changed-files section', async () => {
    planContent = background(`\`${SCHEMA}:175\``);

    expect(await resolveForbiddenChangePlanHold(1764)).toBeNull();
  });

  test.each([
    ['節の外の行番号なしの出現', background(`\`${SCHEMA}\``)],
    ['節の無い本文の引用', `\`${SCHEMA}:175\``],
  ])('holds: %s', async (_label, plan) => {
    planContent = plan;

    expect((await resolveForbiddenChangePlanHold(1764))?.paths).toEqual([SCHEMA]);
  });
});

describe('resolveForbiddenChangePlanHold: 報告が成果物のタスク (task 1869)', () => {
  const OTHER = 'rapitas-backend/prisma/schema/workflow.prisma';
  const NONE = '## 変更予定ファイル\n\nなし\n';
  const cited = `## 既存機能チェック\n\n\`${SCHEMA}\`\n\n${NONE}`;
  const emptyFence = '\n```json:plan-declaration\n{"version":1,"files":[]}\n```\n';
  const setDeliverable = (deliverable: string | null) => {
    declarationRows = { 1869: { deliverable, parentId: null } };
  };
  const paths = async () => (await resolveForbiddenChangePlanHold(1869))?.paths ?? null;

  beforeEach(() => setDeliverable('report'));

  test('report: 節の外の行番号なしパスでは保留しない', async () => {
    planContent = cited;
    expect(await paths()).toBeNull();
  });

  test('report: files 空の宣言と節の外の引用では保留しない', async () => {
    planContent = `## 背景\n\n\`${SCHEMA}:175\`\n\n${NONE}${emptyFence}`;
    expect(await paths()).toBeNull();
  });

  test('report: 節の無い本文の出典では保留しない', async () => {
    planContent = `# 計画\n\n出典は \`${SCHEMA}\` です。\n`;
    expect(await paths()).toBeNull();
  });

  test.each([
    ['変更予定の節', planWith([SCHEMA])],
    ['新規作成の節', `## 新規作成ファイル\n\n- \`${SCHEMA}\`\n`],
  ])('report: 節に書いたスキーマは保留する: %s', async (_label, plan) => {
    planContent = plan;
    expect(await paths()).toEqual([SCHEMA]);
  });

  test('report: 保留するのは節の中のパスだけ', async () => {
    planContent = `## 背景\n\n\`${OTHER}\`\n\n${planWith([SCHEMA])}`;
    expect(await paths()).toEqual([SCHEMA]);
  });

  test('report: 宣言した files のスキーマは保留する', async () => {
    planContent = `${NONE}${emptyFence.replace('[]', JSON.stringify([SCHEMA]))}`;
    expect(await paths()).toEqual([SCHEMA]);
  });

  test.each(['decision', null])('report 以外の宣言は従来どおり保留する: %s', async (value) => {
    setDeliverable(value);
    planContent = cited;
    expect(await paths()).toEqual([SCHEMA]);
  });

  test('report: 親の宣言を子が引き継ぐ', async () => {
    declarationRows = {
      1869: { deliverable: null, parentId: 1866 },
      1866: { deliverable: 'report', parentId: null },
    };
    planContent = cited;
    expect(await paths()).toBeNull();
  });

  test('report: CRLF の計画でも節を区切れる', async () => {
    planContent = cited.replace(/\n/g, '\r\n');
    expect(await paths()).toBeNull();
    planContent = `## 背景\n\n\`${OTHER}\`\n\n${planWith([SCHEMA])}`.replace(/\n/g, '\r\n');
    expect(await paths()).toEqual([SCHEMA]);
  });

  test('宣言を読めなければ保留する', async () => {
    declarationThrows = true;
    planContent = cited;
    expect(await paths()).toEqual([SCHEMA]);
  });

  test.each([
    ['閉じていないコードブロック', '```'],
    ['箇条書きの中のコードブロック', '- ```'],
  ])('report: 節を区切れない計画は保留する: %s', async (_label, fence) => {
    planContent = `## 背景\n\n\`${SCHEMA}\`\n\n${fence}\n${NONE}`;
    expect(await paths()).toEqual([SCHEMA]);
  });
});

describe('buildOverrideInstruction', () => {
  test('names the endpoint, the flag, and the restart consequence', () => {
    const text = buildOverrideInstruction(1100, [SCHEMA]);
    expect(text).toContain('approve-plan');
    expect(text).toContain('overrideReason');
    expect(text).toContain('再起動');
  });
});
