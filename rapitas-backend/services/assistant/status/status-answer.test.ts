/**
 * status-answer tests
 *
 * The three questions the task names — what is running, why is <id> stopped,
 * which questions wait — answered from a fixed {@link StatusSource}: no
 * database, no log file.
 */
import { describe, expect, test } from 'bun:test';
import { answerStatus } from './status-answer';
import { ago, source, task, text } from './status-source.fixture';
import type { CycleEvent, StatusTransition } from './status-source';

const QUESTION = [
  '# 質問',
  '```json:options',
  JSON.stringify({
    questions: [
      {
        id: 'Q1',
        summary: 'テストデータの作り方',
        options: [
          { key: 'A', label: '固定データ' },
          { key: 'B', label: '実DB', mutatesGate: true },
        ],
        recommended: 'A',
        recommendedReason: '計画の§テスト計画に合う',
      },
    ],
  }),
  '```',
].join('\n');

const recheckHeld: StatusTransition = {
  taskId: 1601,
  cause: 'parallel_recheck_held',
  fromStatus: 'plan_approved',
  toStatus: 'plan_approved',
  metadata: JSON.stringify({ opponentTaskId: 1600, files: ['a.ts', 'b.ts'], reason: 'overlap' }),
  createdAt: ago(20),
};

describe('いま何が動いている？', () => {
  test('names each slot, its stage and why the second one is held', async () => {
    const a = await answerStatus(
      source({
        tasks: [task(1600), task(1601, { workflowStatus: 'plan_approved' })],
        transitions: [recheckHeld],
      }),
      { focus: 'running', taskId: null },
    );
    const body = text(a);
    expect(body).toContain('#1600');
    expect(body).toContain('in_progress');
    expect(body).toContain('#1601');
    expect(body).toContain('plan_approved');
    expect(body).toContain('#1600 と重なり');
    expect(body).toContain('a.ts');
    expect(body).toContain('#1590');
  });

  test('says the cycle log could not be read instead of claiming no PR hold', async () => {
    const a = await answerStatus(source({ tasks: [task(1600), task(1601)], events: null }), {
      focus: 'running',
      taskId: null,
    });
    expect(text(a)).toContain('サイクルログを読めませんでした');
  });

  test('a database failure marks its section failed and keeps the others', async () => {
    const a = await answerStatus(source({ failTasks: true }), { focus: 'running', taskId: null });
    const slots = a.sections.find((s) => s.key === 'slots');
    expect(slots?.failed).toBe(true);
    expect(a.sections.find((s) => s.key === 'awaitingCi')?.failed).toBeFalsy();
  });
});

describe('<id> はなぜ止まっている？', () => {
  test('names the opponent task and the overlapping files', async () => {
    const a = await answerStatus(
      source({
        tasks: [task(1601, { workflowStatus: 'plan_approved' })],
        transitions: [recheckHeld],
      }),
      { focus: 'task', taskId: 1601 },
    );
    const hold = a.sections.find((s) => s.key === 'hold');
    expect(hold?.lines.join('\n')).toContain('#1600');
    expect(hold?.lines.join('\n')).toContain('b.ts');
  });

  test('names the PR and files of an open-PR overlap from the cycle log', async () => {
    const events: CycleEvent[] = [
      {
        t: ago(30).toISOString(),
        evt: 'task.implement_overlap_hold',
        task: 1601,
        prs: [1777],
        files: ['x.ts'],
      },
    ];
    const a = await answerStatus(source({ tasks: [task(1601)], events }), {
      focus: 'task',
      taskId: 1601,
    });
    const hold = a.sections.find((s) => s.key === 'hold')?.lines.join('\n') ?? '';
    expect(hold).toContain('PR #1777');
    expect(hold).toContain('x.ts');
  });

  test('a released overlap is not reported as a hold', async () => {
    const events: CycleEvent[] = [
      {
        t: ago(30).toISOString(),
        evt: 'task.implement_overlap_hold',
        task: 1601,
        prs: [1777],
        files: ['x.ts'],
      },
      { t: ago(10).toISOString(), evt: 'task.implement_overlap_released', task: 1601 },
    ];
    const a = await answerStatus(source({ tasks: [task(1601)], events }), {
      focus: 'task',
      taskId: 1601,
    });
    expect(text(a)).not.toContain('PR #1777');
  });

  test('a deferred selection names its PRs and files', async () => {
    const events: CycleEvent[] = [
      {
        t: ago(5).toISOString(),
        evt: 'task.deferred',
        task: 1601,
        cause: 'scope_overlap',
        prNumbers: [1780],
        files: ['y.ts'],
      },
    ];
    const a = await answerStatus(source({ tasks: [task(1601, { status: 'todo' })], events }), {
      focus: 'task',
      taskId: 1601,
    });
    expect(text(a)).toContain('PR #1780');
    expect(text(a)).toContain('y.ts');
  });

  test('prerequisites, halt and exclusion are each a reason', async () => {
    const a = await answerStatus(
      source({
        tasks: [task(1601, { haltReason: 'budget', autoRunExcluded: true })],
        prerequisites: { 1601: [{ id: 1500, title: '前提', status: 'todo' }] },
      }),
      { focus: 'task', taskId: 1601 },
    );
    const hold = a.sections.find((s) => s.key === 'hold')?.lines.join('\n') ?? '';
    expect(hold).toContain('#1500');
    expect(hold).toContain('budget');
    expect(hold).toContain('除外');
  });

  test('an unknown id says so', async () => {
    const a = await answerStatus(source(), { focus: 'task', taskId: 9999 });
    expect(text(a)).toContain('#9999 のタスクは見つかりません');
  });

  test('lists the last bounce reasons and CI result of the task', async () => {
    const a = await answerStatus(
      source({
        tasks: [task(1601)],
        transitions: [
          {
            taskId: 1601,
            cause: 'verify_repair',
            fromStatus: 'x',
            toStatus: 'y',
            metadata: JSON.stringify({ reason: '差分レビュー不合格: 計画の項目が未実施' }),
            createdAt: ago(40),
          },
          {
            taskId: 1601,
            cause: 'ci_repair',
            fromStatus: 'x',
            toStatus: 'y',
            metadata: null,
            createdAt: ago(30),
          },
        ],
      }),
      { focus: 'task', taskId: 1601 },
    );
    expect(text(a)).toContain('計画の項目が未実施');
    expect(text(a)).toContain('CI 失敗・修正中');
  });
});

describe('回答待ちの質問は？', () => {
  test('lists each question with its summary, recommendation and warnings', async () => {
    const a = await answerStatus(
      source({
        tasks: [task(1588, { workflowStatus: 'awaiting_question' })],
        questions: { 1588: QUESTION },
      }),
      { focus: 'questions', taskId: null },
    );
    const body = text(a);
    expect(body).toContain('#1588');
    expect(body).toContain('テストデータの作り方');
    expect(body).toContain('推奨: A');
    expect(body).toContain('ゲートの条件を変えます');
  });

  test('no waiting question is said plainly', async () => {
    const a = await answerStatus(source(), { focus: 'questions', taskId: null });
    expect(text(a)).toContain('回答待ちの質問はありません');
  });
});
