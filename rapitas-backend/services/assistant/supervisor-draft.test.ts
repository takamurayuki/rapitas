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
