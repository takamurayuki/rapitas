/**
 * protected-bold-markers.test
 *
 * Markdown bold markers must not be read as globs by the protected-path readers,
 * while every real glob and named protected path stays detected (task 2057).
 */
import { describe, test, expect } from 'bun:test';
import { blankBoldMarkers } from './protected-bold-markers';
import { findProtectedPathMentions, findProtectedPlanPaths } from './protected-plan-paths';

const FOO = 'services/agents/verification/foo.ts';
const mentions = findProtectedPathMentions;

describe('太字の記法は保護パスの言及ではない', () => {
  test('空の入力は空', () => {
    for (const input of ['', null, undefined]) expect(mentions(input)).toEqual([]);
    expect(blankBoldMarkers('')).toBe('');
  });

  test('太字の中身が保護パスでなければ空', () => {
    expect(mentions('- **plan.md の該当箇所**: 既存機能チェック')).toEqual([]);
  });

  test.each(['a ** b', '** 行頭', '行末 **', '**'])('単独の ** は空: %s', (text) => {
    expect(mentions(text)).toEqual([]);
  });

  test.each(['**該当する plan.md**', '**対象は Prisma**', '**既存機能チェック**'])(
    '閉じ側の ** も読まない: %s',
    (text) => {
      expect(mentions(text)).toEqual([]);
    },
  );

  test.each(['これは**plan.md の件**です', '　**plan.md**　', '（**対象の plan.md**）を確認'])(
    '全角空白と日本語の境界: %s',
    (text) => {
      expect(mentions(text)).toEqual([]);
    },
  );

  test('エスケープ直後の太字を読む', () => {
    expect(mentions(String.raw`"見出し\n**plan.md の件**"`)).toEqual([]);
  });

  test('CRLF と Windows 区切り', () => {
    expect(mentions('**plan.md の件**\r\n**該当箇所**\r\n')).toEqual([]);
    expect(mentions(String.raw`services\**\x`)).not.toEqual([]);
  });
});

describe('保護パスの言及は弱めない', () => {
  test('太字の保護パスは中身を返す', () => {
    expect(mentions(`**${FOO}**`)).toContain(FOO);
  });

  test('太字の末尾の保護パスは中身を返す', () => {
    expect(mentions(`**対象: ${FOO}**`)).toContain(FOO);
    expect(mentions(`**修正対象は ${FOO}**`)).toContain(FOO);
  });

  test.each(['services/workflow/**/completion-gate.ts', '.github/workflows/**'])(
    'パスの一部の ** は検出する: %s',
    (text) => {
      expect(mentions(text)).not.toEqual([]);
    },
  );

  test.each(['`**`', '`a ** b`', '**.ts', 'services**'])('glob は残す: %s', (text) => {
    expect(mentions(text)).not.toEqual([]);
  });

  test('拡張子 glob を開きにしない', () => {
    expect(mentions('**.ts と services**')).toEqual(['**.ts', 'services**']);
  });

  test('太字なしは従来どおり', () => {
    expect(mentions(`${FOO} を直す`)).toContain(FOO);
  });
});

describe('計画の本文の読み取り', () => {
  test('計画側の太字の箇条書きは空', () => {
    expect(findProtectedPlanPaths('- **既存機能**')).toEqual([]);
    expect(findProtectedPlanPaths('| 項目 | **plan.md の該当箇所** |')).toEqual([]);
  });

  test('太字内の先頭ディレクトリは計画側で検出する', () => {
    expect(findProtectedPlanPaths('- **services/workflow/ を再編**')).not.toEqual([]);
  });

  test('否定表現の除外は変わらない', () => {
    expect(findProtectedPlanPaths('- **.husky/** は触れない')).toEqual([]);
  });
});

describe('blankBoldMarkers', () => {
  test('3個以上の * は変えない', () => {
    for (const text of ['***x***', '****', '見出し *** 区切り']) {
      expect(blankBoldMarkers(text)).toBe(text);
    }
  });

  test('開きが続くときは直近を対にする', () => {
    expect(blankBoldMarkers('**a **b**')).toBe('**a   b  ');
  });

  test('長さを保つ', () => {
    const text = '**見出し**\r\n本文 ** 区切り\n**対象**';
    expect(blankBoldMarkers(text)).toBe('  見出し  \r\n本文    区切り\n  対象  ');
  });
});
