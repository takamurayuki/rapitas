/**
 * note-lexical-index tests (nav78 design §2.3 索引)
 *
 * Per-workspace indexes read with an explicit workspace condition, version
 * marks, a request that never waits for a build, and drops on change —
 * including a build that was already running when the drop came.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

type Row = {
  id: string;
  workspaceId: number | null;
  title: string;
  content: string;
  version: string | null;
  updatedAt: Date;
  themeId: number | null;
};
let rows: Row[] = [];
const wheres: unknown[] = [];
let gate: Promise<void> | null = null;
mock.module('../../../config/database', () => ({
  prisma: {
    note: {
      findMany: async (args: { where: { workspaceId: number | null } }) => {
        wheres.push(args.where);
        if (gate) await gate;
        return rows.filter((r) => r.workspaceId === args.where.workspaceId).map((r) => ({ ...r }));
      },
    },
  },
}));
mock.module('../../../config/logger', () => {
  const logger = { info() {}, warn() {}, debug() {}, error() {} };
  return { createLogger: () => logger, logger, getBackendLogFilePath: () => '' };
});

const {
  buildNoteLexicalIndex,
  ensureNoteLexicalIndex,
  invalidateNoteLexicalIndex,
  isPassableContent,
  peekNoteLexicalIndex,
  resetNoteLexicalIndexes,
  versionMark,
} = await import('./note-lexical-index');

const row = (id: string, workspaceId: number | null, content = 'ソラマメ計画の進め方'): Row => ({
  id,
  workspaceId,
  title: id,
  content,
  version: `v-${id}`,
  updatedAt: new Date(Date.UTC(2026, 0, 1)),
  themeId: null,
});

beforeEach(() => {
  rows = [];
  wheres.length = 0;
  gate = null;
  resetNoteLexicalIndexes();
});

describe('versionMark and passable content', () => {
  test('uses version, or updatedAt when the row has none', () => {
    const at = new Date(Date.UTC(2026, 1, 2));
    expect(versionMark({ version: 'abc', updatedAt: at })).toBe('v:abc');
    expect(versionMark({ version: null, updatedAt: at })).toBe(`u:${at.getTime()}`);
  });

  test('legacy editor HTML and blank bodies are not passable', () => {
    expect(isPassableContent('  \n ')).toBe(false);
    expect(isPassableContent('<p>旧エディタ</p>')).toBe(false);
    expect(isPassableContent('# 見出し\n本文')).toBe(true);
  });
});

describe('building', () => {
  test('indexes the whole body (no truncation) and flags unpassable notes', async () => {
    const tail = `${'あ'.repeat(5000)}末尾の固有語`;
    const index = await buildNoteLexicalIndex([
      { ...row('long', null), content: tail },
      { ...row('html', null), content: '<div>x</div>' },
    ]);
    const long = index.docs.find((d) => d.id === 'long')!;
    const code = ('固'.charCodeAt(0) << 16) | '有'.charCodeAt(0);
    expect(long.codes.includes(code)).toBe(true);
    expect(index.docs.find((d) => d.id === 'html')!.eligible).toBe(false);
  });
});

describe('per-workspace cache', () => {
  test('each workspace (and the NULL partition) is read with its own explicit condition', async () => {
    rows = [row('a', 1), row('b', 2), row('n', null)];
    expect((await ensureNoteLexicalIndex(1)).docs.map((d) => d.id)).toEqual(['a']);
    expect((await ensureNoteLexicalIndex(null)).docs.map((d) => d.id)).toEqual(['n']);
    expect(wheres).toEqual([{ workspaceId: 1 }, { workspaceId: null }]);
  });

  test('peek never waits: null while building, the index once built', async () => {
    rows = [row('a', 1)];
    let open: () => void = () => {};
    gate = new Promise((r) => (open = r));
    expect(peekNoteLexicalIndex(1)).toBeNull();
    expect(peekNoteLexicalIndex(1)).toBeNull();
    open();
    await ensureNoteLexicalIndex(1);
    expect(peekNoteLexicalIndex(1)?.docs.map((d) => d.id)).toEqual(['a']);
    expect(wheres).toHaveLength(1); // concurrent callers share one build
  });

  test('a drop only affects its workspace', async () => {
    rows = [row('a', 1), row('b', 2)];
    await ensureNoteLexicalIndex(1);
    await ensureNoteLexicalIndex(2);
    invalidateNoteLexicalIndex(1);
    expect(peekNoteLexicalIndex(2)).not.toBeNull();
    expect(peekNoteLexicalIndex(1)).toBeNull();
  });

  test('a build running when the drop came is not kept as current', async () => {
    rows = [row('a', 1)];
    let open: () => void = () => {};
    gate = new Promise((r) => (open = r));
    const building = ensureNoteLexicalIndex(1);
    invalidateNoteLexicalIndex(1);
    open();
    await building;
    gate = null;
    expect(peekNoteLexicalIndex(1)).toBeNull();
  });
});
