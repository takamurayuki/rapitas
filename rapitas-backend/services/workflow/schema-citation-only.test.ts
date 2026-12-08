/**
 * schema-citation-only.test
 *
 * Fixes each of the four conditions under which a plan's schema mentions are
 * treated as citations only (task 1764), both met and unmet.
 */
import { describe, expect, test } from 'bun:test';
import { isCitationOnlySchemaMention } from './schema-citation-only';

const SCHEMA = 'rapitas-backend/prisma/schema/x.prisma';
const CITED = `${SCHEMA}:175`;
const SERVICE = 'rapitas-backend/services/workflow/foo.ts';

const doc = (...lines: string[]) => lines.join('\n');
const section = (...lines: string[]) =>
  doc('## 変更予定ファイル', '', `- \`${SERVICE}\``, ...lines, '');
const outside = (...lines: string[]) => doc('## 調査', '', ...lines, '');
const cite = outside(`今の定義は \`${CITED}\``);
/** A design-table row holding the citation plus one other cell. */
const row = (other: string) =>
  doc(section(), outside('| 判断 | 根拠 |', '| --- | --- |', `| ${other} | \`${CITED}\` |`));

const judge = isCitationOnlySchemaMention;

describe('条件1: 変更の節があり、節にファイルがある', () => {
  test.each([
    '変更予定ファイル',
    '変更ファイル',
    '対象ファイル',
    '実装ファイル',
    'ファイル計画',
    '新規作成',
    '新規作成ファイル',
    '追加ファイル一覧',
    '新規ファイル（予定）',
    '2. **変更予定ファイル**',
  ])('節の見出し「%s」', (title) => {
    expect(judge(doc(`## ${title}`, `- \`${SERVICE}\``, cite))).toBe(true);
  });

  test.each([
    ['節が無い', cite],
    ['節にファイルが無い', doc('## 変更予定ファイル', '追って書く e.g. prisma.task', cite)],
    ['非対象の見出し', doc('## 変更ファイルの対象外', `- \`${SERVICE}\``, cite)],
    ['変更しない見出し', doc('## 変更しない対象ファイル', `- \`${SERVICE}\``, cite)],
    ['コードブロック内の見出し', doc('```', '## 変更予定ファイル', SERVICE, '```', cite)],
    [
      '同じ階層の次の見出しの下にしかファイルが無い',
      doc('## 変更予定ファイル', '## 調査', SERVICE, cite),
    ],
  ])('不成立: %s', (_name, plan) => {
    expect(judge(plan)).toBe(false);
  });

  test('下位見出しのファイルは節の中', () => {
    expect(judge(doc('## 変更予定ファイル', '### 一覧', `- ${SERVICE}`, cite))).toBe(true);
  });
});

describe('条件2: 出現がすべて行番号付き', () => {
  test.each([
    ['引用が1件', cite],
    ['列番号まで付く', outside(`\`${SCHEMA}:175:3\``)],
    ['Windows の区切り', outside('rapitas-backend\\prisma\\schema\\x.prisma:175')],
    ['引用の他は prisma/schema/ の表記だけ', doc(cite, '`prisma/schema/` に差分が無い')],
    ['生成物 schema.desktop は数えない', doc(cite, 'prisma/schema.desktop/x.prisma')],
  ])('成立: %s', (_name, mention) => {
    expect(judge(doc(section(), mention))).toBe(true);
  });

  test.each([
    ['出現が0件', ''],
    ['行番号の無い出現が混ざる', doc(cite, `\`${SCHEMA}\` は変更しない`)],
    ['#L175 の形', outside(`${SCHEMA}#L175`)],
    ['区切りが逆の出現が混ざる', doc(cite, 'prisma\\schema\\y.prisma')],
    ['glob が混ざる', doc(cite, 'prisma/schema/*.prisma')],
    ['下位ディレクトリの出現が混ざる', doc(cite, 'prisma/schema/sub/y.prisma')],
    ['大文字の出現が混ざる', doc(cite, 'Prisma/Schema/Y.Prisma')],
    ['コードブロック内の出現が混ざる', doc(cite, '```', SCHEMA, '```')],
  ])('不成立: %s', (_name, mention) => {
    expect(judge(doc(section(), mention))).toBe(false);
  });

  test('空の本文は false', () => {
    expect(judge('')).toBe(false);
  });
});

describe('条件3: 節の中にスキーマの記述が無い', () => {
  test.each([
    ['節内の引用', section(`- 理由は \`${CITED}\``)],
    ['ファイル名だけ', section('- x.prisma も見る')],
    ['ディレクトリ表記', section('- `prisma/schema/`')],
    ['区切りの無いディレクトリ名', section('- prisma/schema')],
    ['下位見出しの下', section('### 変更しないファイル', '- x.prisma')],
    ['節の見出し行', doc('## 変更ファイル x.prisma', `- \`${SERVICE}\``)],
    ['節内のコードブロック', section('```', '# コメント', 'x.prisma', '```')],
    ['2つ目の節', doc(section(), '## 新規作成ファイル', '- y.prisma')],
  ])('不成立: %s', (_name, plan) => {
    expect(judge(doc(plan, cite))).toBe(false);
  });

  test('節内の schema.desktop は記述に数えない', () => {
    expect(judge(doc(section('- prisma/schema.desktop を読む'), cite))).toBe(true);
  });
});

describe('条件4: 引用の行の別セルに変更の記述が無い', () => {
  test.each([
    '変更',
    '変えない',
    '追加',
    '修正',
    '削除',
    '新規',
    '作成',
    '移動',
    '改名',
    '分割',
    '置換',
    '置き換える',
    '更新',
    '書き換える',
    '差し替える',
    '直す',
    '直し',
    '足す',
    '足し',
    '加える',
    '増やす',
    '拡張',
  ])('不成立: 別セルの「%s」', (word) => {
    expect(judge(row(`列を${word}`))).toBe(false);
  });

  const W = '`rapitas-backend/prisma/schema/workflow.prisma:175`';
  const T = '`rapitas-backend/prisma/schema/time.prisma:56`';
  const pair = (left: string, right: string) =>
    doc(section(), outside('| 判断 | 根拠 |', '| --- | --- |', `| ${left} | ${right} |`));

  test.each([
    ['同じ引用', pair(W, `${W} に列を追加する`)],
    ['別の引用', pair(W, `${T} に列を追加する`)],
    ['セル順の交換', pair(`${T} に列を追加する`, W)],
  ])('不成立: 変更の記述があるセルにも引用がある(%s)', (_name, plan) => {
    expect(judge(plan)).toBe(false);
  });

  test.each([
    ['引用セルが2つで変更の語が無い', pair(W, `${T} を参照`)],
    ['変更の語が無い', row('列の型を使う')],
    ['引用のセル自体の語は見ない', doc(section(), outside(`| 型 | 追加済みの \`${CITED}\` |`))],
    ['表でない行の語は見ない', doc(section(), outside(`- 追加の根拠は \`${CITED}\``))],
  ])('成立: %s', (_name, plan) => {
    expect(judge(plan)).toBe(true);
  });
});

describe('コードフェンスは種類と長さを区別する', () => {
  const B3 = '```';
  const B4 = '````';
  const T3 = '~~~';
  const T4 = '~~~~';
  const newFiles = doc('## 新規作成ファイル', `- \`${CITED}\``);
  /** A clean section and citation, then the given block, then a section naming the schema. */
  const after = (...block: string[]) => doc(section(), cite, '## 注意', ...block, newFiles);
  /** The same, but the later section names no schema. */
  const clean = (...block: string[]) => doc(...block, section(), cite);

  const blocks: Array<[string, string[]]> = [
    ['4連の中の3連', [B4, B3, B4]],
    ['バッククォートの中のチルダ', [B3, T3, B3]],
    ['チルダの中のバッククォート', [T3, B3, T3]],
    ['4連チルダの中の3連チルダ', [T4, T3, T4]],
    ['情報文字列つきの行は閉じない', [B3, `${B3}ts`, B3]],
    ['開きより長い閉じ', [B3, 'x', B4]],
    ['1〜3文字の字下げ', [`   ${B3}`, 'x', `  ${B3}`]],
    ['行内の3連バッククォートは開きではない', [`${B3}x${B3} を使う`]],
  ];

  test.each(blocks)('後続の節を読み落とさない: %s', (_name, block) => {
    expect(judge(after(...block))).toBe(false);
  });

  test.each(blocks)('閉じた後の節は節として扱う: %s', (_name, block) => {
    expect(judge(clean(...block))).toBe(true);
  });

  test.each([
    ['閉じていないフェンス', [B3]],
    ['短い閉じだけ', [B4, B3]],
    ['箇条書きの行から始まるフェンス', [`- ${B3}`, `  ${B3}`]],
    ['4文字以上の字下げのフェンス', [`    ${B3}`, 'x']],
    ['タブの字下げのフェンス', [`\t${B3}`, 'x']],
  ])('構造が確かめられなければ免除しない: %s', (_name, block) => {
    expect(judge(clean(...block))).toBe(false);
  });

  test.each([
    ['字下げした見出し', '   ## 新規作成ファイル'],
    ['閉じ記号つきの見出し', '## 新規作成 ##'],
  ])('%s も節を開く', (_name, heading) => {
    expect(judge(doc(section(), cite, heading, `- \`${CITED}\``))).toBe(false);
  });
});

test('同じ本文を2回判定しても結果は同じ', () => {
  const plan = doc(section(), cite);
  expect([judge(plan), judge(plan)]).toEqual([true, true]);
});
