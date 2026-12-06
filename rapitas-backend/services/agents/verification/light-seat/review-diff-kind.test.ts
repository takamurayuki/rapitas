/**
 * review-diff-kind.test
 *
 * Which changed files a machine check can settle. The light side is an allow
 * list: anything unrecognised, and any code or protected file in the diff,
 * keeps the review on the current seats.
 */
import { describe, it, expect } from 'bun:test';
import { classifyDiffFile, classifyReviewDiff } from './review-diff-kind';

const file = (filename: string, status = 'modified', patch = '@@ -1 +1 @@\n-a\n+b') => ({
  filename,
  status,
  patch,
});
const kindOf = (filename: string, status?: string, patch?: string) =>
  classifyDiffFile(file(filename, status, patch));

describe('classifyDiffFile', () => {
  it('ドキュメント・テスト・生成物・文言の断片・コードを分ける', () => {
    expect(kindOf('docs/design/ui.md')).toBe('docs');
    expect(kindOf('README.md', 'added')).toBe('docs');
    expect(kindOf('rapitas-backend/services/a.test.ts')).toBe('test');
    expect(kindOf('rapitas-frontend/messages/ja.json')).toBe('generated');
    expect(kindOf('rapitas-backend/prisma/schema.desktop/task.prisma')).toBe('generated');
    expect(
      kindOf(
        'rapitas-frontend/messages/fragments/ja/01-common.json',
        'modified',
        '@@ -1 +1 @@\n-  "save": "保存",\n+  "save": "保存する",',
      ),
    ).toBe('message-fragment');
    expect(kindOf('rapitas-backend/services/a.ts')).toBe('code');
  });

  it('.claude/CLAUDE.md が挙げる保護パスはすべて protected', () => {
    for (const path of [
      'rapitas-backend/services/agents/verification/two-seat-review.ts',
      'rapitas-backend/services/workflow/completion-gate.ts',
      'rapitas-backend/services/workflow/phase-output-validator.ts',
      'rapitas-backend/services/workflow/verify-self-repair.ts',
      'rapitas-backend/services/workflow/phase-critic/index.ts',
      '.github/workflows/ci.yml',
      '.husky/pre-commit',
      'scripts/pre-commit-check.cjs',
      'scripts/auto-fix-commit.cjs',
      'scripts/primary-guard-hook.cjs',
      'rapitas-backend/prisma/schema/task.prisma',
    ]) {
      expect([path, kindOf(path)]).toEqual([path, 'protected']);
    }
  });

  it('保護パス下の test と .md、ルール文書は protected が勝つ', () => {
    for (const path of [
      'rapitas-backend/services/agents/verification/two-seat-review.test.ts',
      'rapitas-backend/services/agents/verification/README.md',
      '.claude/CLAUDE.md',
      '.claude/guides/workflow-steps.md',
      'AGENTS.md',
      'rapitas-frontend/CLAUDE.md',
      'docs/ai-kb/guide.md',
      'rapitas-backend\\services\\agents\\verification\\a.test.ts',
    ]) {
      expect([path, kindOf(path)]).toEqual([path, 'protected']);
    }
  });

  it('削除・改名は code', () => {
    expect(kindOf('docs/a.md', 'deleted')).toBe('code');
    expect(kindOf('services/a.test.ts', 'renamed')).toBe('code');
    expect(kindOf('docs/{a => b}.md')).toBe('code');
    expect(kindOf('docs/a.md -> docs/b.md', 'added')).toBe('code');
  });

  it('拡張子なし・設定・docs 下のスクリプトは code', () => {
    for (const path of ['Dockerfile', 'package.json', 'docs/tool.cjs', '.env.example']) {
      expect([path, kindOf(path)]).toEqual([path, 'code']);
    }
  });

  it('Windows の区切り文字でも同じ判定', () => {
    expect(kindOf('docs\\design\\ui.md')).toBe('docs');
    expect(kindOf('rapitas-frontend\\messages\\en.json')).toBe('generated');
  });

  it('文言の断片: キーの削除、patch なしは code', () => {
    const path = 'rapitas-frontend/messages/fragments/en/02-task.json';
    expect(kindOf(path, 'modified', '@@ -1 +0 @@\n-  "save": "Save",')).toBe('code');
    expect(kindOf(path, 'modified', '@@ -1 +1 @@\n-  "save": "S",\n+  "store": "S",')).toBe('code');
    expect(kindOf(path, 'modified', '-{"a":"1","b":"2"}\n+{"a":"1"}')).toBe('code');
    expect(kindOf(path, 'modified', '')).toBe('code');
    expect(classifyDiffFile({ filename: path, status: 'modified' })).toBe('code');
    expect(kindOf(path, 'added', '--- /dev/null\n+++ b/x\n@@ -0,0 +1 @@\n+  "a": "b"')).toBe(
      'message-fragment',
    );
  });

  it('文言の断片: 離れた場所の同名キーの追加は、削除を相殺しない', () => {
    const path = 'rapitas-frontend/messages/fragments/en/02-task.json';
    const moved = '@@ -1,5 +1,5 @@\n-  "title": "A",\n   },\n   "other": {\n+  "title": "A",';
    expect(kindOf(path, 'modified', moved)).toBe('code');
    const twoHunks = '@@ -1 +0,0 @@\n-  "title": "A",\n@@ -9,0 +9 @@\n+  "title": "B",';
    expect(kindOf(path, 'modified', twoHunks)).toBe('code');
    // The end-of-file marker sits between the two sides of one edit.
    const eof = '@@ -1 +1 @@\n-  "a": "1"\n\\ No newline at end of file\n+  "a": "2"';
    expect(kindOf(path, 'modified', eof)).toBe('message-fragment');
  });

  // Same key name, different parent object, one contiguous change block.
  it.each([
    [
      'a.title を削除し b.title を追加',
      [
        '-    "title": "A"',
        '-  },',
        '-  "b": {',
        '-    "x": "1"',
        '+    "x": "1"',
        '+  },',
        '+  "b": {',
        '+    "title": "A"',
      ],
    ],
    [
      'errors.required を削除し labels.required を追加',
      ['-    "required": "R"', '+  },', '+  "labels": {', '+    "required": "R"'],
    ],
    [
      'ルートの title を削除し dialog 内に title を追加',
      ['-  "title": "T",', '-  "dialog": {', '+  "dialog": {', '+    "title": "T",'],
    ],
    [
      '同じ字下げで別の階層へ移す',
      ['-    "title": "A"', '+  },', '+  "b": {', '+    "title": "A"'],
    ],
    ['字下げだけが違う同名キー', ['-  "title": "T",', '+    "title": "T",']],
    ['親キーの名前の変更', ['-  "errors": {', '+  "labels": {']],
    ['値がオブジェクトに変わる', ['-  "title": "T",', '+  "title": { "x": "T" },']],
    ['1行に2エントリ', ['-  "a": "1", "b": "2"', '+  "a": "1", "c": "2"']],
    ['配列の要素の削除', ['-    "one",']],
    ['変更行がない', [' Binary files differ']],
  ])('文言の断片: %s は code', (_label, lines) => {
    const path = 'rapitas-frontend/messages/fragments/ja/02-task.json';
    expect(kindOf(path, 'modified', ['@@ -1 +1 @@', ...lines].join('\n'))).toBe('code');
  });

  it('文言の断片: 値の変更、キーの追記、追加ファイルは軽い', () => {
    const path = 'rapitas-frontend/messages/fragments/ja/02-task.json';
    const appended =
      '@@ -1 +1,2 @@\r\n-    "a": "{n}件"\r\n+    "a": "{n} 件",\r\n+    "b": "\\"x\\""';
    expect(kindOf(path, 'modified', appended)).toBe('message-fragment');
    const created = '@@ -0,0 +1,3 @@\n+{\n+  "a": { "b": "c" }\n+}';
    expect(kindOf(path, 'added', created)).toBe('message-fragment');
  });
});

describe('classifyReviewDiff', () => {
  it('docs・test・生成物だけなら機械で十分', () => {
    const verdict = classifyReviewDiff([
      file('docs/a.md'),
      file('docs/b.md'),
      file('services/a.test.ts', 'added'),
    ]);
    expect(verdict.machineSufficient).toBe(true);
    expect(verdict.kinds).toEqual({ docs: 2, test: 1 });
  });

  it('code か protected が1件でも混ざれば今の席', () => {
    expect(classifyReviewDiff([file('docs/a.md'), file('a.ts')]).machineSufficient).toBe(false);
    expect(classifyReviewDiff([file('docs/a.md'), file('AGENTS.md')]).machineSufficient).toBe(
      false,
    );
  });

  it('空の一覧は機械で十分ではない', () => {
    expect(classifyReviewDiff([])).toEqual({ machineSufficient: false, kinds: {} });
  });
});
