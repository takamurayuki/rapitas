/**
 * question-timeout.test-helpers
 *
 * In-memory stand-in for the Prisma models the question-timeout modules touch
 * (task, workflowTransition, workflowQueueItem, $transaction). Implements only
 * the filters those modules use, so a test fails loudly on an unexpected shape.
 * Test support only — never imported by product code.
 */
import { createHash } from 'node:crypto';
import type { PrismaClient } from '../../../generated/prisma-sqlite';

export interface FakeTask {
  id: number;
  title: string;
  status: string;
  workflowStatus: string;
  autoRunExcluded: boolean;
  themeId: number | null;
  updatedAt: Date;
}

export interface FakeTransition {
  id: number;
  taskId: number;
  fromStatus: string | null;
  toStatus: string;
  actor: string;
  cause: string;
  metadata: string;
  createdAt: Date;
}

export interface FakeQueueItem {
  id: number;
  taskId: number;
  status: string;
}

type Where = Record<string, unknown>;

function matches(row: Record<string, unknown>, where: Where | undefined): boolean {
  if (!where) return true;
  for (const [key, cond] of Object.entries(where)) {
    if (key === 'NOT') {
      const nots = Array.isArray(cond) ? cond : [cond];
      if (nots.some((n) => matches(row, n as Where))) return false;
      continue;
    }
    const value = row[key];
    if (cond instanceof Date) {
      if (!(value instanceof Date) || value.getTime() !== cond.getTime()) return false;
    } else if (cond && typeof cond === 'object') {
      const c = cond as { in?: unknown[]; contains?: string; not?: unknown };
      if (c.in && !c.in.includes(value)) return false;
      if (c.contains !== undefined && !String(value).includes(c.contains)) return false;
    } else if (value !== cond) {
      return false;
    }
  }
  return true;
}

const newestFirst = (a: FakeTransition, b: FakeTransition) =>
  b.createdAt.getTime() - a.createdAt.getTime() || b.id - a.id;

/**
 * Build a fresh fake database.
 *
 * @param clock - Returns the time stamped on new rows / 新しい行の時刻
 * @returns The fake client plus its tables / 偽クライアントと表
 */
export function createFakeDb(clock: () => Date = () => new Date()) {
  const tasks: FakeTask[] = [];
  const transitions: FakeTransition[] = [];
  const queueItems: FakeQueueItem[] = [];
  const files: { taskId: number; fileType: string; content: string; updatedAt: Date }[] = [];
  let nextId = 1000;
  let tick = 0;
  const failures = { transitionCreate: false, transitionRead: false };

  const db = {
    tasks,
    transitions,
    queueItems,
    files,
    failures,
    workflowFile: {
      findFirst: async (args: { where: Where }) => {
        const f = files.find((x) => matches(x as never, args.where));
        return f ? { ...f } : null;
      },
      // Conditional write (F3): updatedAt moves like Prisma's @updatedAt.
      updateMany: async (args: { where: Where; data: { content: string } }) => {
        const hit = files.filter((x) => matches(x as never, args.where));
        for (const f of hit) {
          f.content = args.data.content;
          f.updatedAt = new Date(clock().getTime() + ++tick);
        }
        return { count: hit.length };
      },
    },
    task: {
      findMany: async (args: { where?: Where }) =>
        tasks.filter((t) => matches(t as never, args?.where)).map((t) => ({ ...t })),
      findUnique: async (args: { where: { id: number } }) => {
        const t = tasks.find((x) => x.id === args.where.id);
        return t ? { ...t } : null;
      },
      updateMany: async (args: { where: Where; data: Partial<FakeTask> }) => {
        const hit = tasks.filter((t) => matches(t as never, args.where));
        for (const t of hit)
          Object.assign(t, args.data, { updatedAt: new Date(clock().getTime() + ++tick) });
        return { count: hit.length };
      },
    },
    workflowTransition: {
      findFirst: async (args: { where?: Where }) => {
        if (failures.transitionRead) throw new Error('transition read failed');
        const hit = transitions.filter((r) => matches(r as never, args?.where)).sort(newestFirst);
        return hit[0] ? { ...hit[0] } : null;
      },
      findMany: async (args: { where?: Where; distinct?: string[] }) => {
        if (failures.transitionRead) throw new Error('transition read failed');
        const hit = transitions.filter((r) => matches(r as never, args?.where));
        if (!args?.distinct) return hit.map((r) => ({ ...r }));
        const seen = new Set<number>();
        return hit.filter((r) => (seen.has(r.taskId) ? false : (seen.add(r.taskId), true)));
      },
      create: async (args: { data: Omit<FakeTransition, 'id' | 'createdAt'> }) => {
        if (failures.transitionCreate) throw new Error('transition write failed');
        const row: FakeTransition = {
          ...args.data,
          fromStatus: args.data.fromStatus ?? null,
          id: nextId++,
          createdAt: new Date(clock().getTime() + transitions.length),
        };
        transitions.push(row);
        return row;
      },
    },
    workflowQueueItem: {
      count: async (args: { where: Where }) =>
        queueItems.filter((q) => matches(q as never, args.where)).length,
      updateMany: async (args: { where: Where; data: Partial<FakeQueueItem> }) => {
        const hit = queueItems.filter((q) => matches(q as never, args.where));
        for (const q of hit) Object.assign(q, { status: args.data.status ?? q.status });
        return { count: hit.length };
      },
    },
    themeAutoRun: { findFirst: async () => ({ enabled: true }) },
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn(db),
  };
  return db;
}

export type FakeDb = ReturnType<typeof createFakeDb>;

/**
 * Add a task waiting on a question, with its pause transition.
 *
 * @param db - Fake database / 偽DB
 * @param over - Task fields to override / 上書きする項目
 * @param pauseAt - When the question was raised / 質問の時刻
 * @returns The task and the pause row / タスクと停止記録
 */
export function seedWaitingTask(db: FakeDb, over: Partial<FakeTask> = {}, pauseAt = new Date(0)) {
  const task: FakeTask = {
    id: 1,
    title: 'テストタスク',
    status: 'todo',
    workflowStatus: 'awaiting_question',
    autoRunExcluded: false,
    themeId: 7,
    updatedAt: new Date(pauseAt.getTime()),
    ...over,
  };
  db.tasks.push(task);
  const pause: FakeTransition = {
    id: db.transitions.length + 1,
    taskId: task.id,
    fromStatus: 'plan_created',
    toStatus: 'awaiting_question',
    actor: 'planner',
    cause: 'file_saved:question',
    metadata: JSON.stringify({ previousStatus: 'plan_created' }),
    createdAt: pauseAt,
  };
  db.transitions.push(pause);
  return { task, pause };
}

/** recommendedReason used by {@link questionMd}. */
export const SAMPLE_REASON = 'plan.md §設計判断の根拠 のとおり品質を優先する';

/**
 * A question.md with one question recommending B; `over` replaces its fields.
 *
 * @param over - Question fields to override / 上書きする項目
 * @param prose - Text before the block / ブロックの前の本文
 * @returns question.md body / 質問の本文
 */
export function questionMd(over: Record<string, unknown> = {}, prose = '# 仕様確認\n\n'): string {
  const q = {
    id: 'Q1',
    summary: '進め方',
    options: [
      { key: 'A', label: '速度を優先する' },
      { key: 'B', label: '品質を優先する', consequence: 'テストを手厚くする' },
    ],
    freeTextRequired: false,
    recommended: 'B',
    recommendedReason: SAMPLE_REASON,
    ...over,
  };
  return `${prose}\`\`\`json:options\n${JSON.stringify({ questions: [q] })}\n\`\`\``;
}

export const FILE_SPLIT_REASON = '実装中の変更が分割先とずれるおそれがあるためです。';
export const fileDigest = (content: string) => ({
  sha256: createHash('sha256').update(content).digest('hex'),
  sizeBytes: Buffer.byteLength(content),
});

/** ファイル件数の確認に使う本文と停止メタデータを一時 DB に用意する。 */
export async function seedFileSplitQuestion(
  db: PrismaClient,
  now: Date,
  stage: 'plan' | 'research' = 'plan',
  recommended = 'keep',
) {
  const previousStatus = stage === 'plan' ? 'plan_created' : 'research_done';
  const task = await db.task.create({
    data: { title: '大きさの確認', status: 'in-progress', workflowStatus: 'awaiting_question' },
  });
  const content = questionMd({
    id: 'file_split',
    summary: '大きいタスクを分けるか',
    options: [
      { key: 'keep', label: '分けずに進める', planImpact: 'none' },
      { key: recommended === 'split' ? 'split' : 'revise', label: '範囲を見直す' },
    ],
    recommended,
    recommendedReason: FILE_SPLIT_REASON,
  });
  const file = await db.workflowFile.create({
    data: {
      taskId: task.id,
      fileType: 'question',
      content,
      ...fileDigest(content),
      updatedAt: now,
    },
  });
  const parts = recommended === 'split' ? [{ title: '前半' }, { title: '後半' }] : [];
  const pause = await db.workflowTransition.create({
    data: {
      taskId: task.id,
      fromStatus: previousStatus,
      toStatus: 'awaiting_question',
      actor: 'system',
      phase: stage,
      cause: 'task_fit_file_split_question',
      createdAt: now,
      metadata: JSON.stringify({
        previousStatus,
        kind: 'execution_continuation',
        fileSplit: { stage, parts, basis: 'file_count_and_subsystems', progress: 'present' },
      }),
    },
  });
  const planContent = '既存の計画';
  const plan = await db.workflowFile.create({
    data: { taskId: task.id, fileType: 'plan', content: planContent, ...fileDigest(planContent) },
  });
  return { task, file, pause, plan, previousStatus };
}
