/**
 * entry-point-match.test
 *
 * Name extraction from the entry column of `## 本番の入口` and the match against
 * changed test files (pure).
 */
import { describe, expect, test } from 'bun:test';
import { evaluateEntryRows, extractEntryNames, rowKey } from './entry-point-match';

const row = (entry: string, component = '`part`', name = 'テスト名') => ({
  component,
  entry,
  test: name,
});
const names = (entry: string) => extractEntryNames(entry).map((n) => `${n.kind}:${n.name}`);
const passes = (entry: string, ...contents: string[]) =>
  evaluateEntryRows([row(entry)], contents).missing.length === 0;

const ENTRY = '`services/x.ts` の `buildFullInstruction`';
// The real second row of task 1898's plan.
const REAL_1898 =
  '`routes/agents/execution/shared/instruction-builder.ts` の `buildFullInstruction` が呼ぶ `buildWorkflowDisabledSection`';
const PART_ONLY = `const { buildWorkflowDisabledSection } =
  await import('../../routes/agents/execution/shared/instruction-workflow-disabled');
buildWorkflowDisabledSection(1898);`;

describe('名前の抽出', () => {
  test.each([
    ['`buildFullInstruction`', ['symbol:buildFullInstruction']],
    ['`foo()`', ['symbol:foo']],
    ['`foo(taskId, x)`', ['symbol:foo']],
    ['`Class.method`', ['symbol:method']],
    ['`mod::func`', ['symbol:func']],
    ['`services/x.ts`', ['file:x.ts']],
    ['`x.ts:120`', ['file:x.ts']],
    ['`.github/workflows/test-lint.yml`', ['file:test-lint.yml']],
    ['`workflow-x`', ['module:workflow-x']],
  ])('%s', (entry, expected) => {
    expect(names(entry)).toEqual(expected);
  });

  test.each([
    '`bun run dev`',
    '`POST /x`',
    '`/tasks/:id`',
    '`tasks/:id`',
    '`GET`',
    '`services/workflow`',
    '`--test-timeout`',
    '同上',
  ])('%s は名前にしない', (entry) => {
    expect(names(entry)).toEqual([]);
  });

  test('「が呼ぶ」の直後の名前だけを外す', () => {
    expect(names(REAL_1898)).toEqual([
      'file:instruction-builder.ts',
      'symbol:buildFullInstruction',
    ]);
    expect(names('`a` が呼ぶ`b` の `c`')).toEqual(['symbol:a', 'symbol:c']);
    // Other phrasings keep the plain rule.
    expect(names('`a` 経由で `b`')).toEqual(['symbol:a', 'symbol:b']);
    expect(names('`b`（`a` から呼ばれる）')).toEqual(['symbol:b', 'symbol:a']);
  });
});

describe('境界の表', () => {
  test('入口の関数名があれば通す', () => {
    expect(passes(ENTRY, 'buildFullInstruction({ taskId: 1 });')).toBe(true);
  });

  test('部品だけを呼ぶテストは返す', () => {
    const target = row(ENTRY, '`VERIFY_CLAIM_GUIDANCE_JA`', '無効モードの指示にも入る');
    expect(evaluateEntryRows([target], [PART_ONLY]).missing).toEqual([target]);
  });

  test('実際の 1898 の2行目は部品だけを呼ぶテストなら返す', () => {
    expect(passes(REAL_1898, PART_ONLY)).toBe(false);
    expect(passes(REAL_1898, 'buildFullInstruction({ taskId: 1898 });')).toBe(true);
  });

  test('入口ファイルの import があれば通す', () => {
    const entry = '`workflow-handlers-resume-dispatch.ts`';
    for (const content of [
      "import { a } from './workflow-handlers-resume-dispatch';",
      "await import('../x/workflow-handlers-resume-dispatch.js');",
      "require('./workflow-handlers-resume-dispatch.ts');",
      "import './workflow-handlers-resume-dispatch';",
    ]) {
      expect(passes(entry, content)).toBe(true);
    }
    expect(passes('`a/index.ts`', "import { x } from '../a';")).toBe(true);
    expect(passes('`workflow-x`', "import { x } from './workflow-x';")).toBe(true);
    expect(passes(entry, "mock.module('./workflow-handlers-resume-dispatch', () => ({}));")).toBe(
      false,
    );
  });

  test('名前の無い行は確かめず記録する', () => {
    const rows = [row('画面の保存ボタン'), row('`POST /x`'), row('`a` を直接', '`p`')];
    const result = evaluateEntryRows(rows, ['a();']);
    expect(result.missing).toEqual([]);
    expect(result.unchecked).toEqual(rows.slice(0, 2));
    // Only the callee is left after the が呼ぶ rule: nothing to check.
    expect(evaluateEntryRows([row('画面 が呼ぶ `b`')], ['']).unchecked).toHaveLength(1);
  });

  test('どれか1つのテストに現れれば通し、行ごとに判定する', () => {
    const rows = [row('`first`'), row('`second`')];
    expect(evaluateEntryRows(rows, ['x', 'first()']).missing).toEqual([rows[1]]);
  });
});

describe('文字と表記', () => {
  test('行キーは表記揺れを畳み大小文字の違う名前は一致しない', () => {
    expect(rowKey(row('`ａ`　の　`b`', 'Ｐ  q'))).toBe(rowKey(row('`a` の `b`', 'P q')));
    expect(rowKey(row('`a`', 'p'))).not.toBe(rowKey(row('`a`', 'q')));
    expect(passes('`buildFullInstruction`', 'buildfullinstruction()')).toBe(false);
  });

  test('似た名前の部分一致は通さない', () => {
    expect(passes('`foo`', 'fooBar(); a$foo(); _foo();')).toBe(false);
    expect(passes('`x.ts`', "import a from './x-postprocess';")).toBe(false);
    expect(passes('`x.ts`', "'x.tsx' 'ax.ts' 'a-x.ts' 'a.x.ts'")).toBe(false);
    expect(passes('`x`', "import a from './x-postprocess';")).toBe(false);
    expect(passes('`workflow-x`', "import a from './workflow-x-postprocess';")).toBe(false);
    expect(passes('`x.ts`', "readFileSync(join(dir, 'x.ts'));")).toBe(true);
  });

  test('CRLF と区切り文字の違いを吸収する', () => {
    expect(passes('`services\\workflow\\x.ts`', "import {\r\n  a,\r\n} from\r\n  './x';\r\n")).toBe(
      true,
    );
    expect(passes('`foo`', 'a\r\nfoo\r\n')).toBe(true);
  });
});
