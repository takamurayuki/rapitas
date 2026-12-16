/**
 * split-inheritance.test
 *
 * Which part a design decision goes to, what the follow-up and the task that
 * stays write about it, and how the report is read (#1661).
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';

let research: string | null = null;
let failRead = false;
mock.module('../../../../../config', () => ({
  prisma: {
    workflowFile: {
      findFirst: async () => {
        if (failRead) throw new Error('read failed');
        return research === null ? null : { content: research };
      },
    },
  },
}));
mock.module('../../../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));

const { childDescription, parentExclusion, readFitDecisions } = await import('./split-inheritance');
const { extractTaskFit } = await import('../../task-fit');
const { withDecisions } = await import('../../task-fit-apply');
const {
  EXCLUDED_DECISION_HEADING,
  INVESTIGATION_DECISION_HEADING,
  readExcludedSummaries,
  dropExcludedDecisionLines,
} = await import('../../../plan-decision/split-exclusion');

const report = (openDecisions: unknown[]) =>
  ['```json task-fit', JSON.stringify({ plannedFiles: ['x.ts'], openDecisions }), '```'].join('\n');
const decisionsOf = (openDecisions: unknown[]) =>
  extractTaskFit(report(openDecisions))!.openDecisions;
const part = (...purposeIds: string[]) => ({
  title: purposeIds[0],
  scope: `${purposeIds[0]}の範囲`,
  files: [],
  purposeIds,
  acceptanceCriteria: [],
  dependsOn: [],
});
const written = (...lines: string[]) =>
  ['本文', '', INVESTIGATION_DECISION_HEADING, ...lines].join('\n');
const keep = (body: string) => body;

beforeEach(() => {
  research = null;
  failRead = false;
});

describe('reading the decisions', () => {
  it('reads purposeIds, normalised like the purpose ids', () => {
    const [first, second, third] = decisionsOf([
      { id: 'd1', summary: 'a', purposeIds: ['p 1', 'p2', ''] },
      { id: 'd2', summary: 'b', purposeIds: [] },
      { id: 'd3', summary: 'c', purposeIds: 'p1' },
    ]);
    expect(first.purposeIds).toEqual(['p-1', 'p2']);
    expect(second.purposeIds).toBeUndefined();
    expect(third.purposeIds).toBeUndefined();
  });

  it('is empty without a research row or a block', async () => {
    expect(await readFitDecisions(1)).toEqual([]);
    research = '本文だけ';
    expect(await readFitDecisions(1)).toEqual([]);
    research = report([{ id: 'd1', summary: 'a' }]);
    expect((await readFitDecisions(1)).map((d) => d.id)).toEqual(['d1']);
  });

  it('does not swallow a failed read', async () => {
    failRead = true;
    await expect(readFitDecisions(1)).rejects.toThrow('read failed');
  });
});

describe('what each part inherits', () => {
  it('書き戻しでも曖昧な旧行は最初の区切りで扱い、別の判断行を保つ', () => {
    const source = written('- API: 認証: 旧値', '- API：認証: 別の旧値');
    const updates = [
      { summary: 'API', text: '短い要約の新値' },
      { summary: 'API: 認証', text: '長い要約の新値' },
    ];
    expect(withDecisions(source, [updates[0]])).toBe(
      written('- API：認証: 別の旧値', '- API: 短い要約の新値'),
    );
    const expected = written('- API: 短い要約の新値', '- API：認証: 長い要約の新値');
    expect(withDecisions(source, updates)).toBe(expected);
    expect(withDecisions(expected, updates)).toBe(expected);
    expect(withDecisions(source, [])).toBe(source);
  });

  it.each([
    ['保存先: DB', 'PostgreSQLを使う'],
    ['API: 認証方式', 'OAuthを採用する'],
    ['Cache: TTL: 方針', '期限切れで削除する'],
  ])('一意に対応する旧判断を分割時に書き直す: %s', (summary, text) => {
    const entries = decisionsOf([{ id: 'd1', summary, purposeIds: ['p1', 'p2'] }]);
    const legacy = `- ${summary}: ${text}: 詳細`;
    const canonical = `- ${summary.replaceAll(': ', '：')}: ${text}: 詳細`;
    const source = written(legacy);
    const child = childDescription(7, 1, part('p2'), source, entries);
    expect(child).toContain(canonical);
    expect(child).not.toContain(legacy);
    expect(childDescription(7, 2, part('p3'), source, entries)).not.toContain(text);
    const kept = parentExclusion([part('p1'), part('p2')], [100], entries);
    const parent = kept.description(source, keep);
    expect(parent).toContain(canonical);
    expect(parent).not.toContain(legacy);
    expect(kept.description(parent, keep)).toBe(parent);
    const excluded = parentExclusion([part('p3'), part('p2')], [100], entries);
    const record = excluded.description(source, keep);
    expect(dropExcludedDecisionLines(record).split(EXCLUDED_DECISION_HEADING)[0]).not.toContain(
      text,
    );
    expect(record).toContain(`- ${summary}\n  決定: ${text}: 詳細`);
  });

  it.each(
    [
      ['保存先', '保存先: 監査ログ'],
      ['キャッシュ', 'キャッシュ: 有効期限'],
      ['API', 'API: 認証: トークン更新'],
    ].flatMap(([short, long]) => [
      [short, long],
      [long, short],
    ]),
  )('要約の前方一致で別判断を継承・除外しない: 保持=%s、除外=%s', (kept, excluded) => {
    const entries = decisionsOf([
      { id: 'd1', summary: kept, purposeIds: ['p1', 'p2'] },
      { id: 'd2', summary: excluded, purposeIds: ['p3'] },
    ]);
    const keptLine = `- ${kept.replaceAll(': ', '：')}: 保持する値: 詳細`;
    const excludedLine = `- ${excluded.replaceAll(': ', '：')}: 除外する値: 詳細`;
    const source = withDecisions('本文', [
      { summary: kept, text: '保持する値: 詳細' },
      { summary: excluded, text: '除外する値: 詳細' },
    ]);
    expect(source).toBe(written(keptLine, excludedLine));
    const child = childDescription(7, 1, part('p2'), source, entries);
    expect(child).toContain(keptLine);
    expect(child).not.toContain(excludedLine);
    const parent = parentExclusion(
      [part('p1'), part('p2'), part('p3')],
      [100, 101],
      entries,
    ).description(source, keep);
    const active = dropExcludedDecisionLines(parent).split(EXCLUDED_DECISION_HEADING)[0];
    expect(active).toContain(keptLine);
    expect(active).not.toContain(excludedLine);
    expect(parent).toContain(`- ${excluded}\n  決定: 除外する値: 詳細`);
    const rewritten = withDecisions(parent, [{ summary: excluded, text: '再調査: 更新後' }]);
    const filtered = dropExcludedDecisionLines(rewritten).split(EXCLUDED_DECISION_HEADING)[0];
    expect(filtered).toContain(keptLine);
    expect(filtered).not.toContain('再調査: 更新後');
    const updated = withDecisions(source, [{ summary: kept, text: '更新値: 詳細' }]);
    expect(updated).toContain(excludedLine);
    expect(updated).not.toContain('保持する値: 詳細');
    expect(withDecisions(updated, [{ summary: kept, text: '更新値: 詳細' }])).toBe(updated);
  });

  it('曖昧な旧形式は最初の区切りで読み、長い要約を推測しない', () => {
    const entries = decisionsOf([
      { id: 'd1', summary: 'API', purposeIds: ['p1'] },
      { id: 'd2', summary: 'API: 認証', purposeIds: ['p2'] },
    ]);
    const source = written('- API: 認証: 値');
    expect(childDescription(7, 1, part('p1'), source, entries)).toContain('- API: 認証: 値');
    expect(childDescription(7, 1, part('p2'), source, entries)).not.toContain('- API: 認証: 値');
    const parent = parentExclusion([part('p2'), part('p1')], [100], entries).description(
      source,
      keep,
    );
    expect(parent.split(EXCLUDED_DECISION_HEADING)[0]).not.toContain('- API: 認証: 値');
    expect(parent).toContain('- API\n  決定: 認証: 値');
  });

  const decisions = decisionsOf([
    { id: 'd1', summary: '一部目', purposeIds: ['p1'] },
    { id: 'd2', summary: '二つの部', purposeIds: ['p2', 'p3'] },
    { id: 'd3', summary: '申告なし' },
    { id: 'd4', summary: '仮の目的', purposeIds: ['p9'] },
  ]);
  const original = written('- 一部目: A', '- 二つの部: B', '- 申告なし: C', '- 仮の目的: D');

  it('gives a follow-up the lines of its decisions only', () => {
    const body = childDescription(7, 1, part('p2'), original, decisions);
    expect(body).toContain(`${INVESTIGATION_DECISION_HEADING}\n- 二つの部: B`);
    for (const other of ['一部目: A', '申告なし: C', '仮の目的: D']) {
      expect(body).not.toContain(other);
    }
    expect(childDescription(7, 2, part('p3'), original, decisions)).toContain('- 二つの部: B');
  });

  it('writes no decision section for a part without one', () => {
    const body = childDescription(7, 1, part('files-1'), original, decisions);
    expect(body).not.toContain(INVESTIGATION_DECISION_HEADING);
    expect(body).toContain('## 元のタスク #7 の説明（参考）\n本文');
  });

  it('records what part 1 does not keep, with the decision and the parts', () => {
    const exclusion = parentExclusion([part('p1'), part('p2'), part('p3')], [100, 101], decisions);
    expect(exclusion.excluded.map((d) => d.id)).toEqual(['d2', 'd3', 'd4']);
    const body = exclusion.description(original, keep);
    expect(body).toContain(`${INVESTIGATION_DECISION_HEADING}\n- 一部目: A`);
    expect(body).toContain(`${EXCLUDED_DECISION_HEADING}\n- 二つの部\n  決定: B`);
    expect(body).toContain('  関係する部: #100、#101');
    expect(body).toContain('- 申告なし\n  決定: C\n  関係する部: 申告なし');
    expect(readExcludedSummaries(body)).toEqual(['二つの部', '申告なし', '仮の目的']);
  });

  it('marks a decision not answered yet', () => {
    const exclusion = parentExclusion([part('p1'), part('p2')], [100], decisions);
    expect(exclusion.description('本文', keep)).toContain('  決定: 分割の時点で未回答');
  });

  it('keeps a summary one of its decisions concerns', () => {
    const twice = decisionsOf([
      { id: 'd1', summary: '同じ要約', purposeIds: ['p1'] },
      { id: 'd2', summary: '同じ要約', purposeIds: ['p2'] },
    ]);
    const parts = [part('p1'), part('p2')];
    expect(parentExclusion(parts, [100], twice).excluded).toEqual([]);
    const body = childDescription(7, 1, parts[1], written('- 同じ要約: A'), twice);
    expect(body).toContain('- 同じ要約: A');
  });

  it('changes nothing without a decision', () => {
    const exclusion = parentExclusion([part('p1'), part('p2')], [100], []);
    expect(exclusion.description(original, keep)).toBe(original);
  });
});

describe('childDescription includes the inherited boundary section', () => {
  const table = '## 境界の表\n| 場合 | 結果 |\n| --- | --- |\n| A行 | a |\n| B行 | b |';

  it('childDescription includes the inherited boundary section', () => {
    const text = childDescription(7, 1, part('p1'), `本文\n\n${table}`, [], [2]);
    expect(text).toContain('## 境界の表（元のタスク #7 から引き継ぎ）\n| 場合 | 結果 |');
    const [own] = text.split('## 元のタスク #7');
    expect(own).toContain('| B行 | b |');
    expect(own).not.toContain('A行');
  });

  it('boundary table row 3: no table leaves output unchanged', () => {
    const text = childDescription(7, 1, part('p1'), '本文', [], [1]);
    expect(text).toBe(childDescription(7, 1, part('p1'), '本文', []));
    expect(text).not.toContain('境界の表');
  });
});
