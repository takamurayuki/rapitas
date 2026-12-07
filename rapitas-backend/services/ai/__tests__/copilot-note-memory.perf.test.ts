/**
 * copilot-note-memory latency test (nav78 design §4.1 condition 11)
 *
 * A workspace of 1,000 notes: with its index built, choosing the notes (steps
 * 1–7) for 20 fixed messages must stay within 100 ms at the 95th percentile;
 * with no index yet, a request must not wait for one (same bound, no keyword
 * candidates). The measured values are printed so the run leaves a record.
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import { setupNoteChatMocks } from './copilot-note-chat.test-setup';
import { addNote, emptyDb, linkToTask } from './copilot-note-memory.test-helpers';

const h = setupNoteChatMocks();
const { selectNoteMemory } = await import('../copilot-note-memory');
const { ensureNoteLexicalIndex, resetNoteLexicalIndexes } =
  await import('../../notes/memory/note-lexical-index');
const { runInWorkspace } = await import('../../tenancy/workspace-context');

const WORDS = [
  '計画',
  '会議',
  '設計',
  '実装',
  '検証',
  '予算',
  '顧客',
  '要件',
  '品質',
  '工程',
  'スケジュール',
  'レビュー',
  'リリース',
  'テスト',
  'デプロイ',
  'バックエンド',
  '画面',
  '通知',
  '同期',
  '検索',
  'ノート',
  'タスク',
  'テーマ',
  'フォルダ',
  '担当',
  '期限',
  '課題',
  '改善',
  '分析',
  '報告',
];
/** Deterministic pseudo-random text so every run measures the same corpus. */
function textOf(seed: number, length: number): string {
  let x = seed * 2654435761;
  let out = '';
  while (out.length < length) {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    out += `${WORDS[x % WORDS.length]}を${WORDS[(x >> 8) % WORDS.length]}する。`;
  }
  return out.slice(0, length);
}

const MESSAGES = Array.from(
  { length: 20 },
  (_, i) =>
    `${WORDS[i % WORDS.length]}と${WORDS[(i * 7) % WORDS.length]}の進め方を${WORDS[(i * 3) % WORDS.length]}について教えて`,
);
const WS = 3;

const p95 = (values: number[]) =>
  [...values].sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1];

beforeAll(() => {
  h.state.db = emptyDb();
  for (let i = 0; i < 1000; i++) {
    addNote(
      h.state.db,
      {
        id: `n${String(i).padStart(4, '0')}`,
        workspaceId: WS,
        title: textOf(i + 1, 20),
        content: textOf(i + 7, 400 + (i % 10) * 260),
      },
      i % 400,
    );
  }
  linkToTask(h.state.db, 1, WS, ['n0001', 'n0002', 'n0003']);
});

describe('condition 11 — selection latency, 1,000 notes', () => {
  test('index built: p95 of 20 messages ≤ 100 ms', async () => {
    const timings = await runInWorkspace(WS, async () => {
      const built = performance.now();
      await ensureNoteLexicalIndex(WS);
      console.log(
        `[condition 11] index build for 1,000 notes: ${(performance.now() - built).toFixed(1)} ms`,
      );
      const out: number[] = [];
      for (const [i, message] of MESSAGES.entries()) {
        const r = await selectNoteMemory({
          message,
          conversationHistory: [],
          taskId: i % 2 === 0 ? 1 : undefined,
          explicit: false,
        });
        expect(r.indexReady).toBe(true);
        out.push(r.elapsedMs);
      }
      return out;
    });
    console.log(
      `[condition 11] built index: p95 ${p95(timings).toFixed(1)} ms, max ${Math.max(...timings).toFixed(1)} ms`,
    );
    expect(p95(timings)).toBeLessThanOrEqual(100);
  });

  test('index not built: the request does not wait and adds no keyword notes', async () => {
    resetNoteLexicalIndexes();
    const r = await runInWorkspace(WS, () =>
      selectNoteMemory({ message: MESSAGES[0], conversationHistory: [], explicit: false }),
    );
    console.log(`[condition 11] unbuilt index: ${r.elapsedMs.toFixed(1)} ms`);
    expect(r.indexReady).toBe(false);
    expect(r.references).toEqual([]);
    expect(r.elapsedMs).toBeLessThanOrEqual(100);
  });
});
