/**
 * supervisor-draft tests
 *
 * "〜を起票して" turned into a draft with the six sections a supervisor
 * writes, the two completion criteria every task gets, similar tasks, and a
 * dependency and priority proposal — from a fixed StatusSource.
 */
import { describe, expect, test } from 'bun:test';
import {
  FIXED_CRITERIA,
  SPLIT_CRITERION,
  TEST_SCOPE_CRITERION,
  buildSupervisorDraft,
  withFixedCriteria,
} from './supervisor-draft';
import { findCriterionIssues } from './criteria-rules';
import { COMPLETENESS_CRITERIA, needsCompletenessCriteria } from './supervisor-draft-criteria';
import { ago, source, task } from './status/status-source.fixture';
import type { StatusSource } from './status/status-source';

const base = {
  title: '差し戻しを減らす',
  doItems: ['原因を分類する', '多い原因を直す'],
  outOfScope: ['新しい画面'],
  proposedCriteria: ['差し戻しの理由が分類される'],
};

function withSimilar(
  s: StatusSource,
  rows: Awaited<ReturnType<StatusSource['listOpenTasksSince']>>,
): StatusSource {
  return { ...s, listOpenTasksSince: async () => rows };
}

describe('buildSupervisorDraft', () => {
  test('has all six sections and quotes the request verbatim as the purpose', async () => {
    const text = '1600 の差し戻しを減らすタスクを起票して';
    const d = await buildSupervisorDraft(
      source({
        tasks: [task(1600, { title: '枠の手放し' })],
        transitions: [
          {
            taskId: 1600,
            cause: 'verify_repair',
            fromStatus: 'a',
            toStatus: 'b',
            metadata: JSON.stringify({ reason: '計画の項目が未実施' }),
            createdAt: ago(60),
          },
        ],
      }),
      { ...base, text },
    );
    expect(d.purpose).toBe(`「${text}」`);
    expect(d.background.join('\n')).toContain('#1600 枠の手放し');
    expect(d.background.join('\n')).toContain('差し戻し 1件');
    expect(d.background.join('\n')).toContain('計画の項目が未実施');
    expect(d.doItems).toEqual(base.doItems);
    expect(d.outOfScope).toEqual(['新しい画面']);
    expect(d.cautions.join('\n')).toContain('prisma/schema/');
    for (const h of ['## 目的', '## 背景', '## やること', '## 範囲外', '## 注意']) {
      expect(d.description).toContain(h);
    }
  });

  test('always carries the test-scope and the 300-line criteria, first', async () => {
    const d = await buildSupervisorDraft(source(), { ...base, text: '何かを起票して' });
    expect(d.criteria.slice(0, 2)).toEqual([TEST_SCOPE_CRITERION, SPLIT_CRITERION]);
    expect(TEST_SCOPE_CRITERION).toContain('直接 import');
    expect(TEST_SCOPE_CRITERION).toContain('1回だけ');
    expect(TEST_SCOPE_CRITERION).toContain('ディレクトリ全体は実行しない');
    expect(SPLIT_CRITERION).toContain('300行');
    // Test files may reach 500 lines (COMPONENT_SPLITTING_POLICY.md, 2026-12-01).
    expect(SPLIT_CRITERION).toContain('テストは500行');
  });

  test('keeps the fixed two even when ten criteria were proposed', async () => {
    const ten = Array.from({ length: 10 }, (_, i) => `条件${i}`);
    const d = await buildSupervisorDraft(source(), {
      ...base,
      proposedCriteria: ten,
      text: 'x を起票して',
    });
    expect(d.criteria).toHaveLength(10);
    expect(d.criteria.slice(0, 2)).toEqual([...FIXED_CRITERIA]);
    expect(d.criteria).toContain('条件0');
    expect(d.criteria).not.toContain('条件9');
  });

  test('says when there is no background fact in the database', async () => {
    const d = await buildSupervisorDraft(source(), { ...base, text: 'まったく新しい話を起票して' });
    expect(d.background).toEqual(['DB で確認できた根拠はありません']);
    expect(d.similar).toEqual([]);
  });

  test('shows similar tasks with a reason, and a dependency on one that shares a file', async () => {
    const s = withSimilar(source({ tasks: [task(1700, { title: '差し戻しを減らす' })] }), [
      {
        id: 1700,
        title: '差し戻しを減らす',
        description: 'loop-metrics.ts を直す',
        status: 'in-progress',
        workflowStatus: 'in_progress',
      },
      { id: 1701, title: '全然違うもの', description: null, status: 'todo', workflowStatus: null },
    ]);
    const d = await buildSupervisorDraft(s, {
      ...base,
      text: 'loop-metrics.ts の差し戻しを減らすタスクを起票して',
    });
    expect(d.similar.map((x) => x.id)).toEqual([1700]);
    expect(d.similar[0].reason).toContain('loop-metrics.ts');
    expect(d.dependsOn.map((x) => x.id)).toEqual([1700]);
    expect(d.background.join('\n')).toContain('#1700');
  });

  test('proposes depending on open tasks named in the request, not finished ones', async () => {
    const d = await buildSupervisorDraft(
      source({ tasks: [task(1600), task(1500, { status: 'done' })] }),
      { ...base, text: '1600 と 1500 の後に続きを起票して' },
    );
    expect(d.dependsOn.map((x) => x.id)).toEqual([1600]);
    expect(d.dependsOn[0].reason).toBeTruthy();
  });

  test('priority follows the urgency words, with a reason', async () => {
    const urgent = await buildSupervisorDraft(source(), { ...base, text: '至急これを起票して' });
    expect(urgent.priority).toMatchObject({ value: 'high' });
    const later = await buildSupervisorDraft(source(), { ...base, text: 'いつかこれを起票して' });
    expect(later.priority.value).toBe('low');
    const plain = await buildSupervisorDraft(source(), { ...base, text: 'これを起票して' });
    expect(plain.priority.value).toBe('medium');
    expect(plain.priority.reason).toBeTruthy();
  });

  test('names the protected path the request touches', async () => {
    const d = await buildSupervisorDraft(source(), {
      ...base,
      text: '.github/workflows/ci.yml を直すタスクを起票して',
    });
    expect(d.cautions.join('\n')).toContain('.github/workflows/');
  });

  test('empty doItems fall back to the title, empty out-of-scope says so', async () => {
    const d = await buildSupervisorDraft(source(), {
      ...base,
      doItems: [],
      outOfScope: [],
      text: 'x を起票して',
    });
    expect(d.doItems).toEqual([base.title]);
    expect(d.outOfScope).toEqual(['指定なし']);
  });
});

describe('withFixedCriteria', () => {
  test('puts the fixed two first, drops duplicates and caps at ten', () => {
    const out = withFixedCriteria([
      SPLIT_CRITERION,
      'a',
      ...Array.from({ length: 12 }, (_, i) => `c${i}`),
    ]);
    expect(out.slice(0, 2)).toEqual([...FIXED_CRITERIA]);
    expect(out.filter((c) => c === SPLIT_CRITERION)).toHaveLength(1);
    expect(out).toHaveLength(10);
  });
});

describe('needsCompletenessCriteria (task 1744)', () => {
  test.each([
    ['残った開発プロセスを停止する', true],
    ['不要なブランチを消す', true],
    ['古い一時ファイルを掃除する', true],
    ['DB の行と実ファイルを照合する', true],
    ['停止しない不具合を直す', true],
    ['削除されないので直す', true],
    ['一時ファイルが削除されない', true],
    ['残ったworktreeが掃除されないのを直す', true],
    ['プロセスが止まらない', true],
    ['停止しないことがある', true],
    ['停止せず残る不具合を直す', true],
    ['自動実行を止めないようにする', false],
    ['サーバーを停止せずに反映する', false],
    ['履歴は消さない', false],
    ['削除は範囲外', false],
    ['取り消し操作の表示を直す', false],
    ['表示崩れを解消し、文言を直す', false],
    ['差し戻しを減らす', false],
    // One clause that is policy does not hide a real target in another.
    ['履歴は消さない。古いログを削除する', true],
    ['', false],
  ])('%s → %s', (text, expected) => {
    expect(needsCompletenessCriteria([text])).toBe(expected);
  });

  test('no text at all asks for nothing', () => {
    expect(needsCompletenessCriteria([])).toBe(false);
  });
});

describe('buildSupervisorDraft and the supervisor lessons (task 1744)', () => {
  const targeted = { ...base, title: '古いログを削除する', text: '古いログを削除して' };

  test('reads the real lesson file and names its headings in the cautions', async () => {
    const d = await buildSupervisorDraft(source(), { ...base, text: 'これを起票して' });
    const cautions = d.cautions.join('\n');
    expect(cautions).toContain('監督の教訓（task-criteria-writing）');
    expect(cautions).toContain('Define success by what was confirmed');
  });

  test('takes the headings from the reader it is given', async () => {
    const d = await buildSupervisorDraft(
      source(),
      { ...base, text: 'これを起票して' },
      { readLessons: async () => ({ status: 'ok', text: 'x', headings: ['差し替えた見出し'] }) },
    );
    expect(d.cautions.join('\n')).toContain('差し替えた見出し');
  });

  test('an unreadable lesson file still gives the draft and the criteria, and says so', async () => {
    const d = await buildSupervisorDraft(source(), targeted, {
      readLessons: async () => {
        throw new Error('io');
      },
    });
    expect(d.cautions.join('\n')).toContain('監督の教訓を読めませんでした');
    expect(d.criteria.slice(2, 4)).toEqual([...COMPLETENESS_CRITERIA]);
  });

  test('every draft warns away from the live backend, its ports and the real GitHub', async () => {
    const d = await buildSupervisorDraft(source(), { ...base, text: 'これを起票して' });
    for (const text of [d.cautions.join('\n'), d.description]) {
      expect(text).toContain('3000');
      expect(text).toContain('3001');
      expect(text).toContain('GitHub');
    }
  });

  test('a targeted request carries the two added criteria after the fixed two', async () => {
    const ten = Array.from({ length: 10 }, (_, i) => `条件${i}`);
    const d = await buildSupervisorDraft(source(), { ...targeted, proposedCriteria: ten });
    const head = [...FIXED_CRITERIA, ...COMPLETENESS_CRITERIA];
    expect(d.fixedCriteria).toEqual(head);
    expect(d.criteria).toEqual([...head, ...ten.slice(0, 6)]);
  });

  test('each of the title, the request and the steps can make it targeted', async () => {
    const plain = { ...base, text: 'これを起票して' };
    for (const input of [
      { ...plain, title: '一時ファイルを掃除する' },
      { ...plain, text: '突き合わせのタスクを起票して' },
      { ...plain, doItems: ['古い行を削除する'] },
    ]) {
      const d = await buildSupervisorDraft(source(), input);
      expect(d.fixedCriteria).toHaveLength(4);
    }
    const outside = await buildSupervisorDraft(source(), {
      ...plain,
      outOfScope: ['古い行を削除する'],
    });
    expect(outside.fixedCriteria).toEqual([...FIXED_CRITERIA]);
  });

  test('the added criteria break no writing rule', () => {
    for (const c of COMPLETENESS_CRITERIA) expect(findCriterionIssues(c, 'jury')).toEqual([]);
  });
});

describe('when the reads fail', () => {
  test('a failing or empty source still gives the six sections and the fixed criteria', async () => {
    const broken: StatusSource = {
      ...source(),
      getTasks: async () => {
        throw new Error('db down');
      },
      listOpenTasksSince: async () => null as unknown as [],
    };
    const d = await buildSupervisorDraft(broken, { ...base, text: '1600 の続きを起票して' });
    expect(d.background).toEqual(['DB で確認できた根拠はありません']);
    expect(d.similar).toEqual([]);
    expect(d.dependsOn).toEqual([]);
    expect(d.criteria.slice(0, 2)).toEqual([...FIXED_CRITERIA]);
  });
});
