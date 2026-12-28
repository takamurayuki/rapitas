/**
 * roadmap-commit.materials.sqlite.test
 *
 * The approved study materials reach every task's stored description, on a
 * real SQLite database (task 2327, scene 6).
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { installSqliteJuryHarness } from '../workflow/jury-review-run.sqlite.test-helpers';

const { db, dispose } = installSqliteJuryHarness();

const { commitRoadmap } = await import('./roadmap-commit');
const { assistantRoadmapRoutes } = await import('../../routes/ai/assistant-roadmap.routes');

afterAll(dispose);

const BOOK = {
  name: 'キタミ式応用情報',
  kind: 'book' as const,
  url: 'https://example.com/kitami',
  reason: '図が多い',
  scope: '全20章',
};
const SITE = {
  ...BOOK,
  name: '過去問道場',
  kind: 'site' as const,
  url: 'https://example.com/dojo',
};

const step = (n: number) => ({
  title: `手順${n}`,
  description: `やること${n}\n\n## 完了条件\n- [ ] 第1章を読み終える`,
  acceptanceCriteria: ['第1章を読み終える'],
});
const plan = (studyMaterials: (typeof BOOK)[] | (typeof SITE)[]) => ({
  goal: '合格する',
  themeChoice: { kind: 'none' as const },
  projectChoice: { kind: 'none' as const },
  steps: [step(1), step(2)],
  studyMaterials,
});

const stored = async (ids: number[]) =>
  Promise.all(
    ids.map(async (id) => (await db.task.findUniqueOrThrow({ where: { id } })).description ?? ''),
  );

describe('commit with study materials', () => {
  test('場面6: 全タスクの本文に教材名と出典が入る', async () => {
    const out = await commitRoadmap(plan([BOOK, SITE]));

    const descriptions = await stored(out.taskIds);
    expect(descriptions).toHaveLength(2);
    for (const text of descriptions) {
      expect(text).toContain(`## 使う教材\n- ${BOOK.name}（本）: ${BOOK.url}`);
      expect(text).toContain(`- ${SITE.name}（サイト）: ${SITE.url}`);
      expect(text.indexOf('## 使う教材')).toBeLessThan(text.indexOf('## 完了条件'));
    }
    expect(out.descriptions).toEqual(descriptions);
  });

  test('承認でもURLの無い教材を入れない', async () => {
    const out = await commitRoadmap(
      plan([
        { ...BOOK, name: 'URL無し', url: '' },
        { ...BOOK, name: 'FTP', url: 'ftp://example.com/x' },
        { ...BOOK, name: '空白入り', url: 'https://example.com/a b' },
      ]),
    );

    const [text] = await stored(out.taskIds);
    expect(text).not.toContain('使う教材');
    expect(out.descriptions).toBeUndefined();
  });

  test('配線: commitのルートが教材を本文に入れる', async () => {
    const res = await assistantRoadmapRoutes.handle(
      new Request('http://localhost/assistant/roadmap/commit', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ confirmed: true, ...plan([BOOK]) }),
      }),
    );
    const out = (await res.json()) as { taskIds: number[]; descriptions?: string[] };

    const descriptions = await stored(out.taskIds);
    expect(descriptions[0]).toContain(BOOK.url);
    expect(out.descriptions).toEqual(descriptions);
  });
});
