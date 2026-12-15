/** ファイル分割と専用回答の実 SQLite 見回りテストを初期化する。 */
import { afterAll, afterEach, beforeEach, mock } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installSqliteJuryHarness } from './jury-review-run.sqlite.test-helpers';
import {
  fileDigest,
  seedFileSplitQuestion,
  FILE_SPLIT_REASON,
} from './question-timeout/question-timeout.test-helpers';

const { db, dispose } = installSqliteJuryHarness();
const config = { ...(await import('../../config')) };
let beforeTransaction: (() => Promise<unknown>) | undefined;
mock.module('../../config', () => ({
  ...config,
  prisma: new Proxy(db, {
    get(target, key, receiver) {
      if (key !== '$transaction') return Reflect.get(target, key, receiver);
      return async (callback: Parameters<typeof db.$transaction>[0]) => {
        const hook = beforeTransaction;
        beforeTransaction = undefined;
        await hook?.();
        return db.$transaction(callback);
      };
    },
  }),
}));
const redispatch = mock(async (_id: number) => undefined);
mock.module('../../routes/workflow/handlers/workflow-handlers-resume-redispatch', () => ({
  triggerRedispatchAfterResume: redispatch,
  triggerReExecutionAfterAnswer: redispatch,
}));
const { realtimeService } = await import('../communication/realtime-service');
realtimeService.broadcast = mock(() => undefined);
const records = { ...(await import('./question-timeout/question-timeout-pass-records')) };
let beforeNotice: (() => Promise<unknown>) | undefined;
mock.module('./question-timeout/question-timeout-pass-records', () => ({
  ...records,
  async notifyOnce(...args: Parameters<typeof records.notifyOnce>) {
    await beforeNotice?.();
    return records.notifyOnce(...args);
  },
}));
const { healStaleQuestionAutoAnswer } = await import('./workflow-reconciler-question-auto-answer');

const dir = mkdtempSync(join(tmpdir(), 'rapitas-qt-split-'));
const oldDir = process.env.RAPITAS_DATA_DIR;
const oldOverride = process.env.RAPITAS_QUESTION_AUTO_ANSWER_MS;
const now = new Date();
const scan = (minutes = 16) =>
  healStaleQuestionAutoAnswer(new Date(now.getTime() + minutes * 60_000));
const seed = (stage?: 'plan' | 'research', recommended?: string) =>
  seedFileSplitQuestion(db, now, stage, recommended);
const heading = '## 自動採用（無応答タイムアウト）';
const adoptedCause = 'question_auto_adopted';
const notifiedCause = 'question_timeout_notified';

beforeEach(async () => {
  beforeTransaction = undefined;
  beforeNotice = undefined;
  process.env.RAPITAS_DATA_DIR = dir;
  delete process.env.RAPITAS_QUESTION_AUTO_ANSWER_MS;
  writeFileSync(
    join(dir, '.question-auto-answer.json'),
    JSON.stringify({ enabled: true, enabledAt: 0 }),
  );
  await db.task.updateMany({ data: { workflowStatus: 'completed' } });
  redispatch.mockClear();
});
afterEach(async () => {
  await db.$executeRawUnsafe('DROP TRIGGER IF EXISTS fail_timeout_adoption');
  if (oldDir === undefined) delete process.env.RAPITAS_DATA_DIR;
  else process.env.RAPITAS_DATA_DIR = oldDir;
  if (oldOverride === undefined) delete process.env.RAPITAS_QUESTION_AUTO_ANSWER_MS;
  else process.env.RAPITAS_QUESTION_AUTO_ANSWER_MS = oldOverride;
});
afterAll(async () => {
  await dispose();
  rmSync(dir, { recursive: true, force: true });
});

const state = (id: number) => db.task.findUniqueOrThrow({ where: { id } });
const artifact = (id: number) => db.workflowFile.findUniqueOrThrow({ where: { id } });
const rows = (taskId: number, cause: string) =>
  db.workflowTransition.findMany({ where: { taskId, cause }, orderBy: { id: 'asc' } });
const notices = (taskId: number, type: string) =>
  db.notification.findMany({
    where: { link: `/?panel=${taskId}`, metadata: { contains: `"${type}"` } },
  });
const selections = (selectedKey: string) => [{ questionId: 'file_split', selectedKey }];

export const onBeforeTransaction = (hook: () => Promise<unknown>) => {
  beforeTransaction = hook;
};
export const onBeforeNotice = (hook: () => Promise<unknown>) => {
  beforeNotice = hook;
};
export {
  db,
  redispatch,
  healStaleQuestionAutoAnswer,
  now,
  scan,
  seed,
  heading,
  adoptedCause,
  notifiedCause,
  state,
  artifact,
  rows,
  notices,
  selections,
  FILE_SPLIT_REASON,
  fileDigest,
};

/** 実際の質問生成を通す。分割が可能な場合だけ推奨を split に差し替える。 */
export async function seedGeneratedSplit(stage: 'plan' | 'research', choice: 'split' | 'revise') {
  const { raiseFileSplitQuestion } = await import('./task-fit/file-split/file-split-question');
  const previousStatus = stage === 'plan' ? 'plan_created' : 'research_done';
  const task = await db.task.create({
    data: {
      title: '一覧の表示と検索を追加',
      status: 'in-progress',
      workflowStatus: previousStatus,
      description: '一覧の表示と検索を追加する。',
      acceptanceCriteria: JSON.stringify(['一覧を表示する', '一覧を検索する']),
    },
  });
  const planContent = '# 計画\n一覧と検索を実装する。';
  const plan =
    stage === 'plan'
      ? await db.workflowFile.create({
          data: {
            taskId: task.id,
            fileType: 'plan',
            content: planContent,
            ...fileDigest(planContent),
          },
        })
      : null;
  const parts =
    choice === 'split'
      ? [
          {
            title: '一覧を表示する',
            scope: '一覧画面',
            files: ['src/list.ts'],
            acceptanceCriteria: ['一覧を表示する'],
            dependsOn: [],
            purposeIds: [],
          },
          {
            title: '一覧を検索する',
            scope: '検索欄',
            files: ['src/search.ts'],
            acceptanceCriteria: ['一覧を検索する'],
            dependsOn: [0],
            purposeIds: [],
          },
        ]
      : [];
  const result = await raiseFileSplitQuestion({
    taskId: task.id,
    stage,
    parts,
    reasons: ['ファイル件数'],
    metrics: null,
    purposeUnreadable: '',
    progress: 'none',
  });
  if (result !== 'asked') throw new Error(`質問の生成に失敗しました（${result}）`);
  const [pause] = await rows(task.id, 'task_fit_file_split_question');
  const generated = await db.workflowFile.findUniqueOrThrow({
    where: { taskId_fileType: { taskId: task.id, fileType: 'question' } },
  });
  const content =
    choice === 'split'
      ? generated.content.replace('"recommended": "keep"', '"recommended": "split"')
      : generated.content;
  const file = await db.workflowFile.update({
    where: { id: generated.id },
    data: { ...fileDigest(content), content, updatedAt: now },
  });
  await db.workflowTransition.updateMany({ where: { taskId: task.id }, data: { createdAt: now } });
  return { task, file, pause, plan, parts };
}
