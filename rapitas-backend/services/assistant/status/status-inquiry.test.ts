/**
 * status-inquiry tests
 *
 * ラピ asking about the agent working on a task (task 1771): the summary of its
 * latest output, the three outcomes of the conversation and their records, on
 * fixed data and on a real SQLite database.
 */
import { describe, expect, spyOn, test } from 'bun:test';
import { REVIEW_COST_COMMAND } from '../../agents/review-cost-rows';
import { listAsksSince } from '../../supervision/ask-rapi/ask-rapi-store';
import { setupAskRapiDb } from '../../supervision/ask-rapi/ask-rapi-service.fixture';
import { answerStatus } from './status-answer';
import {
  inquireStatus,
  readStatusInquiries,
  summarizeAgent,
  STATUS_INQUIRY_TIMEOUT_MS,
} from './status-inquiry';
import { STATUS_LOG_ROWS, type RunningAgent, type StatusInquiryRecord } from './status-source';
import { ago, NOW, source, task, type Fixture } from './status-source.fixture';

const { db, runningTask } = await setupAskRapiDb('status-inquiry-');
const { createPrismaStatusSource } = await import('./status-prisma-source');

const SECRET = 'sk-' + 'a'.repeat(24);
const NOTE = '出力から抜き出したもので、担当の説明ではありません';
const never = () => new Promise<RunningAgent | null>(() => {});

function agent(texts: string[], patch: Partial<RunningAgent> = {}): RunningAgent {
  return {
    executionId: 7,
    role: 'workflow-implementer',
    startedAt: ago(30),
    chunks: texts.map((text) => ({ text, at: ago(3) })),
    ...patch,
  };
}

async function ask(f: Fixture) {
  const inquiries: StatusInquiryRecord[] = [];
  const answer = await answerStatus(source({ tasks: [task(1600)], inquiries, ...f }), {
    focus: 'task',
    taskId: 1600,
    question: '1600 は何してる？',
  });
  return { answer, inquiries, section: answer.sections.find((s) => s.key === 'agent')! };
}

describe('summarizeAgent', () => {
  test('role, last output, last operation, last failure and the tail', () => {
    const lines = summarizeAgent(
      agent(['[Tool: Read] a.ts\n[Tool Error: Edit]\n[Command] bun te', 'st\n\n調べています\n']),
      NOW,
    );
    expect(lines[0]).toBe('担当: 実装（実行 #7、開始 11-29 11:30）');
    expect(lines[1]).toBe('最後の出力: 11-29 11:57（3分前）');
    expect(lines[2]).toBe('直近の操作: [Command] bun test');
    expect(lines[3]).toBe('直近の失敗: [Tool Error: Edit]');
    expect(lines.slice(4)).toEqual([
      '直近の出力:',
      '  [Tool: Read] a.ts',
      '  [Tool Error: Edit]',
      '  [Command] bun test',
      '  調べています',
    ]);
  });

  test('no output yet, and output without any marker', () => {
    expect(summarizeAgent(agent([], { role: null, startedAt: null }), NOW)).toEqual([
      '担当: 役割不明（実行 #7、開始 不明）',
      '出力はまだありません',
    ]);
    expect(summarizeAgent(agent(['\n  \n']), NOW)[1]).toBe('出力はまだありません');
    const plain = summarizeAgent(agent(['考えています'], { role: 'workflow-other' }), NOW);
    expect(plain[0]).toStartWith('担当: other（');
    expect(plain.slice(2)).toEqual([
      '直近の出力に失敗の目印はありません',
      '直近の出力:',
      '  考えています',
    ]);
  });

  test('a full window drops its first line, which may be cut; one short of it does not', () => {
    const texts = (n: number) => Array.from({ length: n }, (_, i) => `行${i}\n`);
    const full = summarizeAgent(agent(['先頭\n', ...texts(STATUS_LOG_ROWS - 1)]), NOW).join('\n');
    expect(full).not.toContain('先頭');
    expect(summarizeAgent(agent(['先頭\n', '次\n']), NOW).join('\n')).toContain('先頭');
    const oneLine = summarizeAgent(agent(Array(STATUS_LOG_ROWS).fill('あ')), NOW);
    expect(oneLine.slice(1)).toEqual([
      '最後の出力: 11-29 11:57（3分前）',
      '直近の出力に表示できる行はありません',
    ]);
  });

  test('keeps the last 8 lines, each at most 200 characters', () => {
    const lines = summarizeAgent(
      agent([Array.from({ length: 10 }, (_, i) => `${i}:${'y'.repeat(300)}`).join('\n')]),
      NOW,
    );
    const tail = lines.slice(lines.indexOf('直近の出力:') + 1);
    expect(tail).toHaveLength(8);
    expect(tail[0]).toStartWith('  2:');
    expect(tail.every((l) => l.length === 202)).toBe(true);
  });

  test('masks before cutting, also a secret split over two chunks', () => {
    const lines = summarizeAgent(
      agent([`${'x'.repeat(190)}${SECRET.slice(0, 8)}`, `${SECRET.slice(8)}\n`]),
      NOW,
    ).join('\n');
    expect(lines).not.toContain('sk-a');
    expect(lines).toContain('[REDACTED');
  });
});

describe('inquireStatus through answerStatus', () => {
  test('answers with the summary and records it', async () => {
    const { answer, inquiries, section } = await ask({
      runningAgents: { 1600: agent([`鍵は ${SECRET} です`]) },
    });
    expect(answer.sections.map((s) => s.key).slice(0, 2)).toEqual(['task', 'agent']);
    expect(section.notes).toEqual([NOTE]);
    expect(section.failed).toBeUndefined();
    expect(inquiries).toHaveLength(1);
    expect(inquiries[0]).toMatchObject({
      version: 1,
      kind: 'status_inquiry',
      taskId: 1600,
      executionId: 7,
      role: 'workflow-implementer',
      question: '1600 は何してる？',
      answeredBy: 'rapi',
      outcome: 'answered',
      reason: null,
      answerLines: section.lines,
    });
    expect(inquiries[0].key).toStartWith('status:');
    expect(JSON.stringify([section, inquiries])).not.toContain(SECRET);
  });

  test('no running agent is a refusal, not a failure', async () => {
    const { inquiries, section } = await ask({});
    expect(section).toEqual({ key: 'agent', lines: ['いま動いている担当はいません'] });
    expect(inquiries[0]).toMatchObject({ outcome: 'refused', reason: 'no_running_agent' });
  });

  test('a read that throws is recorded and shown as failed', async () => {
    const inquiries: StatusInquiryRecord[] = [];
    const result = await inquireStatus(
      {
        ...source({ inquiries }),
        readRunningAgent: () => {
          throw new Error('db down');
        },
      },
      { taskId: 1600, question: '' },
    );
    expect(result.failed).toBe(true);
    expect(inquiries[0]).toMatchObject({ outcome: 'refused', reason: 'read_failed' });
  });

  test('a read past the deadline times out; its late result adds nothing', async () => {
    const inquiries: StatusInquiryRecord[] = [];
    let finish = (_: RunningAgent | null) => {};
    const result = await inquireStatus(
      {
        ...source({ inquiries }),
        readRunningAgent: () => new Promise((resolve) => (finish = resolve)),
      },
      { taskId: 1600, question: '状況' },
      { timeoutMs: 10 },
    );
    finish(agent(['late']));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(result.failed).toBe(true);
    expect(result.notes?.join()).toContain('時間内');
    expect(inquiries).toHaveLength(1);
    expect(inquiries[0]).toMatchObject({ outcome: 'timed_out', reason: 'deadline_passed' });
  });

  test('the default deadline is 10 seconds', async () => {
    expect(STATUS_INQUIRY_TIMEOUT_MS).toBe(10_000);
    const timer = spyOn(globalThis, 'setTimeout');
    await inquireStatus(source(), { taskId: 1600, question: '' });
    expect(timer.mock.calls.some((c) => c[1] === 10_000)).toBe(true);
    timer.mockRestore();
  });

  test('an unrecorded conversation returns no summary', async () => {
    const { section } = await ask({
      runningAgents: { 1600: agent(['秘密の作業']) },
      failRecordInquiry: true,
    });
    expect(section.failed).toBe(true);
    expect(JSON.stringify(section)).not.toContain('秘密の作業');
  });

  test('asking twice records two rows; a missing task or "running" records none', async () => {
    const inquiries: StatusInquiryRecord[] = [];
    const s = source({ tasks: [task(1600)], inquiries });
    await answerStatus(s, { focus: 'task', taskId: 1600 });
    await answerStatus(s, { focus: 'task', taskId: 1600 });
    await answerStatus(s, { focus: 'task', taskId: 9999 });
    await answerStatus(s, { focus: 'running', taskId: null });
    expect(inquiries).toHaveLength(2);
    expect(new Set(inquiries.map((i) => i.key)).size).toBe(2);
    expect(inquiries[0].question).toBe('');
  });
});

describe('on a real database', () => {
  const real = () => createPrismaStatusSource();
  const askNow = (taskId: number, s = real(), timeoutMs?: number) =>
    inquireStatus(s, { taskId, question: `${taskId} は何してる？` }, { timeoutMs });
  const log = (executionId: number, n: number, logChunk = `行${n}\n`) =>
    db.agentExecutionLog.create({ data: { executionId, logChunk, sequenceNumber: n } });
  const snapshot = async () => ({
    runs: await db.agentExecution.findMany({ orderBy: { id: 'asc' } }),
    sessions: await db.agentSession.findMany({ orderBy: { id: 'asc' } }),
    transitions: await db.workflowTransition.count(),
  });

  test('reads the newest rows of the running execution without touching it', async () => {
    const { taskId, sessionId, executionId } = await runningTask();
    for (let n = 0; n <= STATUS_LOG_ROWS; n += 1) await log(executionId, n);
    await db.agentExecution.create({
      data: { sessionId, command: REVIEW_COST_COMMAND, status: 'completed' },
    });
    const before = await snapshot();
    const read = await real().readRunningAgent(taskId);
    expect(read?.executionId).toBe(executionId);
    expect(read?.chunks).toHaveLength(STATUS_LOG_ROWS);
    expect(read?.chunks[0].text).toBe('行1\n');
    const result = await askNow(taskId);
    expect(result.lines.join('\n')).toContain(`  行${STATUS_LOG_ROWS}`);
    expect(await snapshot()).toEqual(before);
  });

  test('a finished latest execution means nobody is running', async () => {
    const { taskId, executionId } = await runningTask();
    await db.agentExecution.update({ where: { id: executionId }, data: { status: 'completed' } });
    expect(await real().readRunningAgent(taskId)).toBeNull();
  });

  test('every outcome is read back by task; ask rows are counted as before', async () => {
    const { taskId } = await runningTask();
    const other = await runningTask();
    const askRow = (key: string, resultJson: string) =>
      db.assistantAction.create({
        data: {
          capabilityId: 'supervision.answer-record',
          status: 'executed',
          taskId,
          argumentsJson: JSON.stringify({ key }),
          resultJson,
        },
      });
    await askRow('ask:ok', JSON.stringify({ kind: 'ask_rapi', key: 'ask:ok', taskId }));
    await askRow('ask:broken', 'not json');
    const counts = async () => {
      const { asks, unreadable } = await listAsksSince(db as never, new Date(0));
      return [asks.length, unreadable];
    };
    const before = await counts();
    expect(before).toEqual([1, 1]);

    await askNow(taskId);
    await db.agentExecution.updateMany({ data: { status: 'completed' } });
    await askNow(taskId);
    await askNow(taskId, { ...real(), readRunningAgent: never }, 10);
    await askNow(other.taskId);

    const { inquiries, unreadable } = await readStatusInquiries(db as never, taskId);
    expect(inquiries.map((i) => i.outcome)).toEqual(['answered', 'refused', 'timed_out']);
    expect(inquiries.every((i) => i.taskId === taskId)).toBe(true);
    expect(unreadable).toBe(0);
    expect(await counts()).toEqual(before);
    const rows = await db.assistantAction.findMany({
      where: { taskId, argumentsJson: { startsWith: '{"key":"status:' } },
      orderBy: { id: 'asc' },
    });
    expect(rows.map((r) => r.status)).toEqual(['executed', 'refused', 'refused']);
    expect(rows.every((r) => r.capabilityId === 'supervision.answer-record')).toBe(true);

    await askRow('status:broken', '{"kind":"other"}');
    expect((await readStatusInquiries(db as never, taskId)).unreadable).toBe(1);
    expect(await readStatusInquiries(db as never, 999_999)).toEqual({
      inquiries: [],
      unreadable: 0,
    });
  });
});
