/**
 * split-decision-fixtures
 *
 * In-memory database, decisions and answers of split-decision-check.test.
 * Test support only — production code never imports it.
 */

/** One stored task row. */
export type Row = Record<string, unknown>;

interface Transition {
  id: number;
  taskId: number;
  cause: string;
  toStatus: string;
  metadata: string;
  createdAt: Date;
}

/** The task that is split. */
export const PARENT = 7;
/** Task rows by id. */
export const tasks = new Map<number, Row>();
/** Workflow files by `<taskId>:<fileType>`. */
export const files = new Map<string, string>();
let transitions: Transition[] = [];
let nextTask = 100;
let nextRow = 1;

/** Empty every table and the id counters. */
export function resetDb(): void {
  tasks.clear();
  files.clear();
  transitions = [];
  nextTask = 100;
  nextRow = 1;
}

/** File a follow-up the way createTask does, without a parentId. */
export function fileTask(input: Row): Row {
  const id = nextTask++;
  const row = { id, title: input.title, description: input.description, parentId: null };
  tasks.set(id, row);
  return { ...row };
}

/** Store one transition row. */
export function add(
  taskId: number,
  cause: string,
  metadata: unknown,
  toStatus = 'research_done',
): void {
  const id = nextRow++;
  transitions.push({
    id,
    taskId,
    cause,
    toStatus,
    metadata: JSON.stringify(metadata),
    createdAt: new Date(1000 + id),
  });
}

type Where = { taskId?: number; cause?: string | { in: string[] }; fileType?: string };
const matching = (where: Where) =>
  transitions.filter((t) => {
    if (where.taskId !== undefined && t.taskId !== where.taskId) return false;
    if (where.cause === undefined) return true;
    return typeof where.cause === 'string'
      ? t.cause === where.cause
      : where.cause.in.includes(t.cause);
  });

/** The slice of Prisma the split and the check touch, filtered by `where`. */
export const prisma = {
  task: {
    findUnique: async (a: { where: { id: number } }) => {
      const row = tasks.get(a.where.id);
      return row ? { ...row } : null;
    },
    findFirst: async (a: { where: { description: { contains: string } } }) =>
      [...tasks.values()].find((t) =>
        String(t.description).includes(a.where.description.contains),
      ) ?? null,
    update: async (a: { where: { id: number }; data: Row }) => {
      Object.assign(tasks.get(a.where.id) ?? {}, a.data);
      return {};
    },
  },
  workflowFile: {
    findFirst: async (a: { where: Where }) => {
      const content = files.get(`${a.where.taskId}:${a.where.fileType}`);
      return content === undefined ? null : { content, updatedAt: new Date(1500) };
    },
  },
  workflowTransition: {
    findFirst: async (a: { where: Where }) => matching(a.where).reverse()[0] ?? null,
    findMany: async (a: { where: Where }) => matching(a.where),
    create: async (a: { data: { taskId: number; cause: string; metadata: string } }) => {
      add(a.data.taskId, a.data.cause, JSON.parse(a.data.metadata), 'plan_created');
      return {};
    },
  },
};

const decision = (id: string, summary: string, label: string, purposeIds?: string[]) => ({
  id,
  summary,
  ...(purposeIds ? { purposeIds } : {}),
  options: [
    { key: 'A', label, consequence: '' },
    { key: 'B', label: 'やらない', consequence: '' },
  ],
  recommended: 'A',
  recommendedReason: '',
});

/** Choice of the decision of part 1. */
export const FIRST = '統合元を想起の対象から除外する';
/** Choice of the decision of part 2. */
export const SECOND = '否定行は一度だけの手順で消す';
/** Choice of the decision no purpose claims. */
export const NOBODY = '集計は別の欄に表示する形にする';
/** The investigation's open decisions. */
export const DECISIONS = [
  decision('d1', '統合元の扱い', FIRST, ['p1']),
  decision('d2', '否定行の片付け方', SECOND, ['p2']),
  decision('d3', '集計の出し方', NOBODY),
];
/** research.md carrying those decisions. */
export const RESEARCH = [
  '```json task-fit',
  JSON.stringify({ plannedFiles: ['x.ts'], openDecisions: DECISIONS }),
  '```',
].join('\n');
/** A decision a person wrote. */
export const HUMAN = '保存先はデータベースにする';
/** An intake answer a person wrote. */
export const SUPPLEMENT = '文言は日本語で書いてください';
/** The parent's description before the split. */
export const ORIGINAL_DESCRIPTION = [
  '知識の扱いを直す。',
  '',
  '## 決定事項',
  `- ${HUMAN}`,
  '',
  '## 仕様補足（ユーザー回答）',
  SUPPLEMENT,
].join('\n');

/** A part of a purpose split. */
export const part = (id: string) => ({
  title: `${id}の目的`,
  scope: `${id}の範囲`,
  files: [`${id}.ts`],
  purposeIds: [id],
  acceptanceCriteria: [`${id} が通る`],
  dependsOn: [] as number[],
});

/** An answer composed by the question UI. */
export const UI_ANSWER = [
  `## design:d1: 統合元の扱い\n選択: ${FIRST}`,
  `## design:d2: 否定行の片付け方\n選択: ${SECOND}`,
  `## design:d3: 集計の出し方\n自由入力: ${NOBODY}\n\n空行の後の続きも同じ回答`,
  '## criteria: 完了条件を書き換えるか\n選択: 今の完了条件のまま進める',
].join('\n\n');
/** An answer typed as plain text. */
export const PLAIN_ANSWER = [
  `design:d1: A。${FIRST}。`,
  `design:d2: A。${SECOND}。`,
  `design:d3：A。${NOBODY}。`,
  '',
  'ほかは推奨どおりに進めてください。',
].join('\n');
