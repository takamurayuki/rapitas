/**
 * screen-design-rule-proposal.test
 *
 * The weekly proposal (task 2283, scenes 5-8): the model's answer is replaced and
 * runScreenDesignRuleProposals is called; the notices and the ids sent are checked.
 */
import { describe, it, expect, mock, beforeEach, afterAll } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

type Row = Record<string, unknown>;

const bare = mkdtempSync(join(tmpdir(), 'rule-bare-'));
const documented = mkdtempSync(join(tmpdir(), 'rule-doc-'));
mkdirSync(join(documented, 'docs', 'design'), { recursive: true });
writeFileSync(join(documented, 'docs', 'design', 'visual.md'), '# visual\n');
afterAll(() => {
  for (const dir of [bare, documented]) rmSync(dir, { recursive: true, force: true });
});

let rows: Row[] = [];
let logs: Row[] = [];
const noop = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../../config', () => ({
  prisma: {
    workflowTransition: { findMany: async () => rows },
    activityLog: {
      findMany: async () => [...logs],
      create: async (a: { data: Row }) => {
        const row = { id: logs.length + 1, createdAt: new Date(), ...a.data };
        logs.push(row);
        return row;
      },
    },
  },
  createLogger: () => noop,
}));
mock.module('../../../config/logger', () => ({ createLogger: () => noop }));

const { runScreenDesignRuleProposals } = await import('./screen-design-rule-proposal');

let nextId = 1;
const note = (taskId: number, text: string, dir = ''): Row => ({
  id: nextId,
  taskId,
  cause: 'screen_mock_chosen',
  metadata: JSON.stringify({ comments: [{ text, target: null }] }),
  createdAt: new Date(2026, 11, 1, 0, 0, nextId++),
  task: {
    title: `task ${taskId}`,
    themeId: 7,
    workspaceId: null,
    workingDirectory: dir || null,
    theme: null,
  },
});

const sent: string[] = [];
const notices: { message: string; link: string; type: string }[] = [];
const idsOf = (prompt: string) => [...prompt.matchAll(/^### id: (\S+)$/gm)].map((m) => m[1]);
const runWith = (answer: unknown) =>
  runScreenDesignRuleProposals({
    ask: async (prompt) => {
      sent.push(prompt);
      return typeof answer === 'string' ? answer : JSON.stringify(answer);
    },
    notify: async (params) => void notices.push(params),
  });
const rule = (evidenceIds: unknown[], text = 'ボタンは右寄せにする') => ({
  rule: text,
  evidenceIds,
});

beforeEach(() => {
  nextId = 1;
  rows = [note(1, '右寄せ'), note(2, 'ボタンを右に'), note(1, '右側へ')];
  logs = [];
  sent.length = 0;
  notices.length = 0;
});

describe('runScreenDesignRuleProposals', () => {
  it('根拠が2タスク以上の案だけ通知する', async () => {
    expect(await runWith([rule(['1:0', '2:0'])])).toBe(1);
    expect(notices).toHaveLength(1);
    expect(idsOf(sent[0])).toEqual(['3:0', '2:0', '1:0']);
  });

  it('根拠が1タスクだけの案は通知しない', async () => {
    expect(await runWith([rule(['1:0', '3:0'])])).toBe(0);
    expect(notices).toHaveLength(0);
    expect(logs).toHaveLength(0);
  });

  it('入力に無いidは捨てる', async () => {
    expect(await runWith([rule(['99:0', 5, '1:0', '3:0'])])).toBe(0);
    expect(notices).toHaveLength(0);
    expect(await runWith([rule(['99:0', '1:0', '1:0', '2:0'])])).toBe(1);
    expect(notices).toHaveLength(1);
    expect(JSON.parse(logs[0].metadata as string).evidence.map((e: Row) => e.id)).toEqual([
      '1:0',
      '2:0',
    ]);
  });

  it('同じidは先の案だけが使う', async () => {
    expect(await runWith([rule(['1:0', '2:0']), rule(['1:0', '2:0'], '別の文')])).toBe(1);
  });

  it('記録済みのidは渡さない', async () => {
    for (const status of ['rejected', 'approved', 'pending']) {
      logs = [{ id: 1, metadata: JSON.stringify({ status, evidence: [{ id: '1:0' }] }) }];
      sent.length = 0;
      await runWith([]);
      expect(idsOf(sent[0])).toEqual(['3:0', '2:0']);
    }
  });

  it('決まり文の長さと改行の形', async () => {
    expect(await runWith([rule(['1:0', '2:0'], 'あ'.repeat(201))])).toBe(0);
    expect(await runWith([rule(['1:0', '2:0'], '1行目\n2行目')])).toBe(0);
    expect(await runWith([rule(['1:0', '2:0'], '   ')])).toBe(0);
    expect(await runWith([rule(['1:0', '2:0'], 'あ'.repeat(200))])).toBe(1);
  });

  it('通知は決まりの1行とリンクを持つ', async () => {
    await runWith(`答え:\n\`\`\`json\n${JSON.stringify([rule(['1:0', '2:0'])])}\n\`\`\``);
    expect(notices[0]).toMatchObject({
      type: 'screen_design_rule_proposal',
      message: 'ボタンは右寄せにする',
      link: '/system-prompts',
    });
    const stored = JSON.parse(logs[0].metadata as string);
    expect(stored).toMatchObject({
      docPath: 'docs/design/ui-design-language.md',
      status: 'pending',
      themeId: 7,
    });
  });

  it('モデル失敗では何も記録しない', async () => {
    expect(await runWith('これは JSON ではありません [')).toBe(0);
    expect(
      await runScreenDesignRuleProposals({
        ask: async () => {
          throw new Error('timeout');
        },
        notify: async () => void notices.push({ message: '', link: '', type: '' }),
      }),
    ).toBe(0);
    expect(logs).toHaveLength(0);
    expect(notices).toHaveLength(0);
  });

  it('通知の失敗でも記録は残る', async () => {
    const made = await runScreenDesignRuleProposals({
      ask: async () => JSON.stringify([rule(['1:0', '2:0'])]),
      notify: async () => {
        throw new Error('down');
      },
    });
    expect(made).toBe(1);
    expect(logs).toHaveLength(1);
  });

  it('文書の無いプロジェクトは提案しない', async () => {
    rows = [note(1, 'a', bare), note(2, 'b', bare)];
    expect(await runWith([rule(['1:0', '2:0'])])).toBe(0);
    expect(sent).toHaveLength(0);
    expect(logs).toHaveLength(0);
  });

  it('文書のあるプロジェクトは visual.md への提案にする', async () => {
    nextId = 1;
    rows = [note(1, 'a', documented), note(2, 'b', documented)];
    expect(await runWith([rule(['1:0', '2:0'])])).toBe(1);
    expect(JSON.parse(logs[0].metadata as string).docPath).toBe('docs/design/visual.md');
  });

  it('指摘が1タスク分しかなければ呼ばない', async () => {
    rows = [note(1, 'a'), note(1, 'b')];
    expect(await runWith([])).toBe(0);
    expect(sent).toHaveLength(0);
  });

  it('実行中の再呼び出しは同じ結果を共有する', async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    let asked = 0;
    const deps = {
      ask: async () => {
        asked++;
        await held;
        return JSON.stringify([rule(['1:0', '2:0'])]);
      },
      notify: async () => {},
    };
    const first = runScreenDesignRuleProposals(deps);
    const second = runScreenDesignRuleProposals(deps);
    release();
    expect(await Promise.all([first, second])).toEqual([1, 1]);
    expect(asked).toBe(1);
    expect(logs).toHaveLength(1);
  });
});
