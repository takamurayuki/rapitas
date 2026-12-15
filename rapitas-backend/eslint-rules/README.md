# eslint-rules — カスタム ESLint ルール

このディレクトリはプロジェクト固有の ESLint ルールを格納します。  
ルールは使うパッケージの ESLint 設定で登録する。バックエンド向けは `rapitas-backend/eslint.config.mjs`、`no-icon-collision` と `no-task-link-without-header` は `rapitas-frontend/eslint.config.mjs`。ルート の `eslint-shared.mjs` は共通の severity（`stagedSeverity()`）だけを提供し、ルールは登録しない。

---

## 実装済みルール一覧

| ファイル | ルール名 | 概要 |
|---|---|---|
| `no-raw-prisma-insensitive.mjs` | `no-raw-prisma-insensitive` | Prisma クエリ内の生 `mode: 'insensitive'` を禁止。SQLite は非サポートのため `getInsensitiveMode()` を使う必要がある |
| `no-icon-collision.mjs` | `no-icon-collision` | `lucide-react` アイコンの ICON_POLICY 違反を検知（`warn`）。既知衝突グリフ（`KNOWN_COLLISIONS`、現在は空）と所有グリフの許可パス外使用（`Lightbulb` など）を報告する |
| `no-unguarded-task-delete.mjs` | `no-unguarded-task-delete` | `<obj>.task.delete` / `deleteMany` を削除の集約点 `services/task/task-deletion.ts` 以外で書くことを禁止（`error`）。保護フラグ・worktree 掃除・ゴミ箱コピー・計測値退避を飛ばさないため |
| `no-direct-blocked-write.mjs` | `no-direct-blocked-write` | `<obj>.task` の書き込みに `status: 'blocked'` を入れること（同じファイル内の変数・そのプロパティ参照・enum を経由する場合を含む。追跡は `no-direct-blocked-write-trace.mjs`）と、削除した `writeBlockedTask` の利用を、集約関数 `services/workflow/blocked-task-write.ts` 以外で禁止（`error`）。停止理由の行が残らないブロックを作らないため |
| `require-validated-id-param.mjs` | `require-validated-id-param` | パスパラメータを検証せずに `parseInt` / `Number` / `+` で数値化することを禁止（`error`）。`parseInt` は途中までの数字を返すため別の行を指してしまう |
| `prefer-test-each-for-similar.mjs` | `prefer-test-each-for-similar` | 同じ describe 内で長い共通接頭辞を持つ `it` / `test` を `test.each` にまとめるよう促す（テストファイルのみ、`warn`） |
| `no-unscoped-pr-number-lookup.mjs` | `no-unscoped-pr-number-lookup` | `gitHubPullRequest` クエリの `where` で `integrationId` を伴わない `prNumber` 単独指定を禁止（リポジトリ間PR取り違え防止）。正典 `services/github/pr-lookup.ts` のみ除外 |
| `no-task-link-without-header.mjs` | `no-task-link-without-header` | タスク詳細ページへの画面遷移に `showHeader` が無いものを禁止（`error`）。このページは `showHeader=true` が無いとグローバルヘッダーを隠すため、戻る手段ごと消える。`withHeaderVisible()` 経由なら可。REST パスと区別するため、`router.push`/JSX `href`/`location.href`/`link`・`href` プロパティのみ検査する |

---

## テスト実行

```bash
# ルール別テストのみ実行
bun test eslint-rules/no-raw-prisma-insensitive.test.mjs
bun test eslint-rules/no-icon-collision.test.mjs

# CI ゲートスイート全体（他テストと合わせて実行）
bun run test:ci
```

### no-icon-collision の severity 方針と拡張手順

- **severity は `warn`**。許可パス外の既存使用が残っているため `error` 化はしない。
- `error` への昇格は、違反ファイルの修正（別タスク）完了後に `rapitas-frontend/eslint.config.mjs` の `'local/no-icon-collision': 'warn'` を `'error'` に変更する。
- **ポリシーマップの拡張**: `eslint-rules/icon-policy-map.mjs` の `OWNED_ICONS` / `KNOWN_COLLISIONS` に追記し、`.claude/icon-policy/glyphs-*.md` の該当行と同期して更新する。

---

## 新規ルールの追加手順

### 1. ルール本体を作成する

`eslint-rules/<rule-name>.mjs` を作成する。雛形:

```js
/**
 * <rule-name>
 *
 * <1行: このルールが検出するもの>
 * <1行: このルールが対象 "しない" もの（誤検知除外の境界）>
 */

/** @type {import('eslint').Rule.RuleModule} */
const rule = {
  meta: {
    type: 'problem', // 'problem' | 'suggestion' | 'layout'
    docs: {
      description: '<短い説明（eslint --rule-info 表示用）>',
      recommended: true,
    },
    messages: {
      myMessageId: '<エラーメッセージ本文>',
    },
    schema: [], // ルールオプションなしの場合は空配列
    fixable: null, // 自動修正ありなら 'code'
  },

  create(context) {
    return {
      // AST ノードビジター
      Property(node) {
        // ... 検出ロジック ...
        context.report({ node, messageId: 'myMessageId' });
      },
    };
  },
};

export default rule;
```

- **パーサ非依存**にする（TypeScript 構文への対応は `TSAsExpression` 等で分岐）
- 型情報が不要なら `@typescript-eslint/parser` なしで実装できる

### 2. テストファイルを作成する

`eslint-rules/<rule-name>.test.mjs` を作成する。雛形:

```js
/**
 * <rule-name>.test.mjs
 *
 * Unit tests for the <rule-name> ESLint rule.
 */

import { describe, expect, it } from 'bun:test';
import { Linter } from 'eslint';
import rule from './<rule-name>.mjs';

// NOTE: RuleTester.run() は内部で describe() を呼ぶため bun:test の it() 内で使えない。
// Linter.verify() を直接呼ぶことで各ケースを個別の it() として可視化する。
function runRule(code, extraLanguageOptions = {}) {
  const linter = new Linter();
  return linter.verify(code, {
    plugins: { local: { rules: { '<rule-name>': rule } } },
    rules: { 'local/<rule-name>': 'error' },
    languageOptions: { ecmaVersion: 2022, sourceType: 'module', ...extraLanguageOptions },
  });
}

describe('<rule-name> — valid', () => {
  it('① 正常なコード', () => {
    expect(runRule(`/* 正常なコード */`)).toHaveLength(0);
  });
});

describe('<rule-name> — invalid', () => {
  it('① 違反コード', () => {
    const msgs = runRule(`/* 違反コード */`);
    expect(msgs).toHaveLength(1);
    expect(msgs[0].messageId).toBe('myMessageId');
  });
});
```

### 3. ESLint 設定に登録する

ルールを使うパッケージの `eslint.config.mjs`（バックエンドなら `rapitas-backend/eslint.config.mjs`）の `localPlugin` と `rules` に追加する:

```js
import myRule from './eslint-rules/<rule-name>.mjs';

const localPlugin = {
  rules: {
    'no-raw-prisma-insensitive': noRawPrismaInsensitive,
    '<rule-name>': myRule, // 追加
  },
};

export default [
  {
    files: ['**/*.ts'],
    plugins: { local: localPlugin },
    rules: {
      'local/no-raw-prisma-insensitive': 'error',
      'local/<rule-name>': 'error', // 追加
    },
  },
];
```

### 4. CI ゲートに登録する

`scripts/ci-gate-tests.txt` にテストファイルのパスを追記する（追記前に `bun run test:ci` でローカルグリーンを確認）:

```
eslint-rules/<rule-name>.test.mjs
```

---

## 設計上の注意

- **TypeScript 構文への対応**: espree（デフォルト）は `as const` などの TS 構文を解析できない。TypeScript 固有のコードパスをテストするには、テストファイル内で `@typescript-eslint/parser` を使った別の Linter インスタンスを用意する（`no-raw-prisma-insensitive.test.mjs` の末尾を参照）。
- **誤検知を最小化**: `mode: 'insensitive'` 系のルールのように、同名プロパティが別コンテキストで有効な場合は境界条件をテストに含める。
- **`fixable`**: 自動修正ありのルールは `create()` 内で `fixer.replaceText()` 等を返す。修正は壊れにくいもの（単純な置換）のみ自動化する。
