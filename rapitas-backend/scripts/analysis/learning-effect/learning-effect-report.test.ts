/**
 * learning-effect-report テスト
 *
 * 受入条件2、4、5、6: 通しの出力と、失敗したときに表を出さないこと。
 */
import { describe, expect, it } from 'bun:test';
import { run } from './learning-effect-report';
import { fakeFetch, fixtureRoutes, knowledge, page } from './learning-effect.fixture';

const DOC = '# T\n## Some lesson\n';
const deps = (over: Record<string, unknown> = {}) => ({
  fetchFn: fakeFetch(fixtureRoutes()),
  readLessons: () => [{ file: 'a.md', markdown: DOC }],
  lessonDate: async () => new Date('2026-10-01T00:00:00Z'),
  lessonKinds: { 'a.md::Some lesson': 'ci_failure' as const },
  ...over,
});
const ARGS = ['--as-of', '2026-12-05T00:00:00Z'];

describe('run', () => {
  it('週次の表、照合の3値、教訓と知識の表、2つの一覧を出す', async () => {
    const result = await run(ARGS, deps());
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('対象行の数: 2');
    expect(result.stdout).toContain('同じ差し戻しの重複として除いた件数: 0');
    expect(result.stdout).toContain('表の合計: 2');
    expect(result.stdout).toContain('| Some lesson (a.md) | 2026-10-01 | ci_failure |');
    expect(result.stdout).toContain('supervisor_lesson:freeze-scope-of-sprawling-tasks');
    expect(result.stdout).toContain('## 前後で減っていない学び');
    expect(result.stdout).toContain('## 指示に入っていない学び');
    expect(result.stdout).toContain('LearningPattern');
  });

  it('減っていない学びが無ければ0件、あれば一覧に載せる', async () => {
    const none = await run(ARGS, deps());
    expect(none.stdout).toContain('## 前後で減っていない学び\n\n0件');

    // A record older than the before window makes the lesson judgeable.
    const routes = fixtureRoutes();
    const old = {
      id: 100,
      taskId: 2,
      cause: 'ci_repair',
      metadata: {},
      createdAt: '2026-09-01T00:00:00Z',
    };
    routes['/workflow/tasks/2/transitions'] = {
      success: true,
      taskId: 2,
      count: 1,
      transitions: [old],
    };
    const listed = await run(
      ARGS,
      deps({
        fetchFn: fakeFetch(routes),
        lessonDate: async () => new Date('2026-11-01T00:00:00Z'),
      }),
    );
    expect(listed.stdout).toContain('- Some lesson (a.md): ci_failure 0→0');
  });

  it('基準時刻より後に入った教訓も表から落とさず、期間不足にする', async () => {
    const result = await run(
      ARGS,
      deps({ lessonDate: async () => new Date('2026-12-05T09:00:00Z') }),
    );
    expect(result.stdout).toContain('| Some lesson (a.md) | 2026-12-05 | ci_failure |');
    expect(result.stdout).toContain('期間不足');
    expect(result.stdout).toContain('教訓 1件');
  });

  const incomplete: Array<[string, string, unknown]> = [
    ['全体の知識が空ページ', '/knowledge?sortBy=createdAt&sortOrder=desc', page([], 5)],
    [
      '手順書の件数が total を超える',
      '/knowledge?sourceType=playbook',
      page([knowledge(12, 'playbook', 'task_1', '2026-10-01T00:00:00Z')], 0),
    ],
  ];

  it.each(incomplete)('%s なら表を出さない', async (_name, query, body) => {
    const routes = { ...fixtureRoutes(), [`${query}&page=1&limit=100`]: body };
    const result = await run(ARGS, deps({ fetchFn: fakeFetch(routes) }));
    expect([result.code, result.stdout]).toEqual([1, '']);
  });

  it('全体の知識がページ間で一部重複するなら表を出さない', async () => {
    const recent = (from: number, count: number) =>
      Array.from({ length: count }, (_, i) =>
        knowledge(from + i, 'task_pattern', 't', '2026-12-05T02:00:00Z'),
      );
    const old = knowledge(9000, 'task_pattern', 't', '2026-09-01T00:00:00Z');
    const query = '/knowledge?sortBy=createdAt&sortOrder=desc';
    const routes = {
      ...fixtureRoutes(),
      [`${query}&page=1&limit=100`]: page(recent(2000, 100), 150),
      [`${query}&page=2&limit=100`]: page([...recent(2051, 49), old], 150),
    };
    const result = await run(ARGS, deps({ fetchFn: fakeFetch(routes) }));
    expect([result.code, result.stdout]).toEqual([1, '']);
  });

  it('見出しのバックスラッシュと縦棒は表の列を増やさないように逃がす', async () => {
    // The heading ends a backslash right before a pipe: escaping only the pipe
    // would turn it into an escaped backslash followed by a live separator.
    const title = String.raw`a\|b \d`;
    const result = await run(
      ARGS,
      deps({
        readLessons: () => [{ file: 'a.md', markdown: `# T\n## ${title}\n` }],
        lessonKinds: { [`a.md::${title}`]: 'ci_failure' as const },
      }),
    );
    expect(result.stdout).toContain(String.raw`| a\\\|b \\d (a.md) | 2026-10-01 |`);
  });

  it('archived の知識は専用経路だけの除外と分かる形で一覧に載せる', async () => {
    const routes = fixtureRoutes();
    const archived = knowledge(12, 'playbook', 'task_1', '2026-10-01T00:00:00Z');
    routes['/knowledge?sourceType=playbook&page=1&limit=100'] = page([
      { ...archived, forgettingStage: 'archived' },
    ]);
    const result = await run(ARGS, deps({ fetchFn: fakeFetch(routes) }));
    expect(result.stdout).toContain(
      '- archived の知識(手順書の専用経路は除外。通常の想起の候補には残る): #12 task_1',
    );
  });

  const failures: Array<[string, string[], Record<string, unknown>]> = [
    ['--as-of が無い', [], {}],
    ['--as-of が日時でない', ['--as-of', 'yesterday'], {}],
    ['読み取りの失敗', ARGS, { fetchFn: fakeFetch({}) }],
    [
      'git の失敗',
      ARGS,
      {
        lessonDate: async () => {
          throw new Error('git failed');
        },
      },
    ],
  ];

  it.each(failures)('%s なら終了コード1で表を出さない', async (_name, argv, over) => {
    const result = await run(argv, deps(over));
    expect(result.code).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).not.toBe('');
  });
});
