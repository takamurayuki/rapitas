/**
 * finding-references テスト
 *
 * 指摘の evidence / repro / summary から、パス・行・識別子を取り出す表。
 */
import { describe, test, expect } from 'bun:test';
import { extractFindingReferences } from './finding-references';

const refs = (evidence: string) => extractFindingReferences({ summary: '', evidence });

/** パスの候補（本体と、日本語の前置きを外した別名）。 */
const names = (evidence: string) =>
  refs(evidence).paths.flatMap((p) => [p.path, ...p.alternatives]);

describe('参照の抽出の表', () => {
  const lineTable: Array<[string, string, Array<[number, number]>]> = [
    ['src/a.ts:10', 'src/a.ts', [[10, 10]]],
    ['src/a.ts:10-20', 'src/a.ts', [[10, 20]]],
    ['src/a.ts:10–20', 'src/a.ts', [[10, 20]]],
    ['src/a.ts：10', 'src/a.ts', [[10, 10]]],
    ['src/a.ts#L10-L20', 'src/a.ts', [[10, 20]]],
    ['src/a.ts:20-10', 'src/a.ts', [[10, 20]]],
    ['`src/a.ts` の実装', 'src/a.ts', []],
    ['(src/a.ts) を参照', 'src/a.ts', []],
    ['app/[id]/page.tsx:3', 'app/[id]/page.tsx', [[3, 3]]],
    ['app/(group)/page.tsx', 'app/(group)/page.tsx', []],
    ['rapitas-backend\\services\\a.ts:5', 'rapitas-backend/services/a.ts', [[5, 5]]],
    ['config/.env.local を読む', 'config/.env.local', []],
    ['package.json', 'package.json', []],
    ['src/a.test.ts.', 'src/a.test.ts', []],
  ];
  for (const [input, path, lines] of lineTable) {
    test(`パス: ${input}`, () => {
      const [first] = refs(input).paths;
      expect(first?.path).toBe(path);
      expect(first?.lines.map((l) => [l.start, l.end])).toEqual(lines);
    });
  }

  test('日本語が隣接していてもパスを取り出せる', () => {
    expect(names('ここはsrc/a.tsの10行目')).toContain('src/a.ts');
    expect(names('a.tsとb.tsの両方')).toContain('b.ts');
    expect(names('docs/設計.md を参照')).toContain('docs/設計.md');
  });

  test('process.env.X はパスにしない', () => {
    expect(refs('process.env.RAPITAS_X が未設定').paths).toEqual([]);
  });

  test('識別子: バッククォート・camelCase・PascalCase・_・呼び出し', () => {
    const r = extractFindingReferences({
      summary: 'resolveReportVerdict と ReviewHold と MAX_ITEMS と save( が `queue` を壊す',
    });
    expect(r.identifiers).toEqual([
      'resolveReportVerdict',
      'ReviewHold',
      'MAX_ITEMS',
      'save',
      'queue',
    ]);
  });

  test('a.b は末尾の名前、$ を含む名前、日本語の隣接', () => {
    const r = extractFindingReferences({
      summary: 'this.repo.updateQueueを呼ぶと `$transaction` が失敗する',
    });
    expect(r.identifiers).toEqual(['updateQueue', '$transaction']);
  });

  test('除外語とパスの中の名前は識別子にしない', () => {
    const r = extractFindingReferences({
      summary: '`null` と `await` と if (x)',
      evidence: 'src/myHelper.ts:1',
    });
    expect(r.identifiers).toEqual([]);
  });

  test('識別子は指摘1件で8個まで、超過数を返す', () => {
    const many = Array.from({ length: 10 }, (_, i) => `fnName${i}`).join(' ');
    const r = extractFindingReferences({ summary: many });
    expect(r.identifiers).toHaveLength(8);
    expect(r.droppedIdentifiers).toBe(2);
  });

  test('evidence・repro・summary を読み、同じパスの行はまとめる', () => {
    const r = extractFindingReferences({
      summary: 'a.ts:30 が壊れる',
      evidence: 'a.ts:10',
      repro: 'runJob() を呼ぶ',
    });
    expect(r.paths).toHaveLength(1);
    expect(r.paths[0]!.lines.map((l) => l.start)).toEqual([10, 30]);
    expect(r.identifiers).toEqual(['runJob']);
  });

  test('参照がなければ空', () => {
    expect(extractFindingReferences({ summary: '境界値が未処理' })).toEqual({
      paths: [],
      identifiers: [],
      droppedIdentifiers: 0,
    });
  });
});
