/**
 * Workflow Implementer Guidance
 *
 * Self-contained instruction blocks of the implementer prompt (TDD protocol,
 * dependency / prisma refusals, plan heading). Does not assemble the context
 * itself — see workflow-implementer-context.ts.
 */
import { planIdentityLine } from './plan-identity';

// Without this, an unlisted new test surfaces only in PR CI (PRs #1998 / #1999). Appended
// as item 5 with no heading, so the TDD block stays a single prompt part.
const TEST_LIST_RULE: Record<'ja' | 'en', string> = {
  ja:
    '\n5. `rapitas-backend/scripts/check-unlisted-tests.ts` がある場合、backend に新しく足すテストは `rapitas-backend/scripts/` の一覧のどれか1つに `rapitas-backend/` からの相対パスで載せる（未登録は CI で失敗する）。上から順に判定する。\n' +
    '   - `generated/prisma-sqlite` を直接またはヘルパー経由で読む: `sqlite-compat-tests.txt` だけに載せる（ファイル名に `.sqlite.` が無くても同じ）\n' +
    '   - ルートの配線やガードを固定する: `route-regression-tests.txt`\n' +
    '   - それ以外: `ci-gate-tests.txt`',
  en:
    '\n5. If `rapitas-backend/scripts/check-unlisted-tests.ts` exists, list every new backend test in one of the manifests under `rapitas-backend/scripts/`, as a path relative to `rapitas-backend/` (an unlisted test fails CI). Decide top-down.\n' +
    '   - Loads `generated/prisma-sqlite`, directly or through a helper: `sqlite-compat-tests.txt` only (even without `.sqlite.` in the file name)\n' +
    '   - Pins route wiring or guards: `route-regression-tests.txt`\n' +
    '   - Anything else: `ci-gate-tests.txt`',
};

/**
 * Builds the TDD protocol instruction block appended to the implementer
 * prompt, or `''` for tasks with no testable behavior. Required for all
 * substantive tasks (R? — full-project TDD adoption), not just bug fixes —
 * see `requiresTestsForTask`'s doc comment (automated-verifier.ts) for the
 * scope decision this mirrors. The verification gate enforces "a test file
 * changed" (coverage) AND, when one did, that it genuinely fails without this
 * diff's source changes (red-state check) — so tell the implementer the exact
 * protocol up front instead of bouncing it later. Bug fixes get a
 * defect-framed variant (looksLikeBugFixTask); everything else gets the
 * feature/acceptance-framed variant, since "reproduce the defect" makes no
 * sense for new behavior. Pure given its inputs (the dynamic import is
 * side-effect-free), so it's unit-testable without the rest of
 * buildImplementerContext's DB-backed dependencies.
 *
 * @param taskText - Task title + description. / タスクのタイトルと説明
 * @param language - Output language. / 出力言語
 * @returns The instruction block (leading blank line included), or ''. / 指示ブロック（先頭に空行を含む）または空文字
 */
export async function buildTddProtocolSection(
  taskText: string,
  language: 'ja' | 'en',
): Promise<string> {
  // Dynamic import avoids a workflow↔agents/verification import cycle (same
  // reason the pre-TDD-adoption bug-fix-only check used one here).
  const { looksLikeBugFixTask, looksLikeTrivialTask } =
    await import('../agents/verification/automated-verifier');
  if (looksLikeTrivialTask(taskText)) return '';
  if (looksLikeBugFixTask(taskText)) {
    const bugFixProtocol =
      language === 'ja'
        ? '\n\n## バグ修正の必須手順（検証ゲートで強制されます）\n' +
          '1. 修正の**前に**、不具合を再現する失敗テストを書き、現状コードで失敗することを確認する（RED）。\n' +
          '2. 修正を実装し、そのテストが通ることを確認する（GREEN — fail→pass が完了の根拠）。\n' +
          '3. 検証ゲートは (a) 再現テストの追加・更新があること、(b) そのテストが本差分のソース変更なしでは実際に失敗すること、の両方を確認します。後付けで書いた「差分が無くても通る」テストは差し戻されます。\n' +
          '4. UI操作のみで再現するなどテスト化が本当に不可能な場合のみ、その理由を最終サマリに明記してください。'
        : '\n\n## Bug-fix protocol (enforced by the verification gate)\n' +
          '1. BEFORE fixing, write a failing test that reproduces the defect and confirm it fails on the current code (RED).\n' +
          '2. Implement the fix and confirm that test now passes (GREEN — the fail→pass transition is the completion evidence).\n' +
          "3. The gate checks BOTH that a reproducing/regression test was added or changed, AND that it genuinely fails without this diff's source changes. A test written after the fact that would pass regardless is bounced.\n" +
          '4. Only when a test is genuinely impossible (e.g. UI-interaction-only repro) state the reason in your final summary.';
    return bugFixProtocol + TEST_LIST_RULE[language];
  }
  const tddProtocol =
    language === 'ja'
      ? '\n\n## TDDの必須手順（検証ゲートで強制されます）\n' +
        '1. 実装の**前に**、受入基準を満たすことを確認するテストを書き、現状コードで失敗することを確認する（RED）。\n' +
        '2. そのテストが通る最小限の実装を行う（GREEN — fail→pass が完了の根拠）。\n' +
        '3. 検証ゲートは (a) テストの追加・更新があること、(b) そのテストが本差分のソース変更なしでは実際に失敗すること、の両方を確認します。実装後にまとめて書いた「差分が無くても通る」テストは差し戻されます。\n' +
        '4. ドキュメントのみ・設定値のみ・依存バージョンのみの変更など、テスト化できる振る舞いが無い場合のみ、その理由を最終サマリに明記してください。'
      : '\n\n## TDD protocol (enforced by the verification gate)\n' +
        '1. BEFORE implementing, write a test that encodes the acceptance criteria and confirm it fails on the current code (RED).\n' +
        '2. Implement the minimal change that makes it pass (GREEN — the fail→pass transition is the completion evidence).\n' +
        "3. The gate checks BOTH that a test was added or changed, AND that it genuinely fails without this diff's source changes. A test written after the fact that would pass regardless is bounced.\n" +
        '4. Only when there is no testable behavior (docs-only, config-only, dependency-only) state the reason in your final summary.';
  return tddProtocol + TEST_LIST_RULE[language];
}

/**
 * Guidance for when the implementer discovers it needs a package that is not declared.
 *
 * Task 1215: the refusal said only "install is unnecessary", so an agent that really
 * needed @vitest/coverage-v8 retried as `sed package.json && pnpm install`, then `pnpm add`.
 *
 * @param language - Output language. / 出力言語
 * @returns Guidance block with leading blank line. / 先頭に空行を持つ案内ブロック
 */
export function buildDependencyChangeGuidance(language: 'ja' | 'en'): string {
  return language === 'ja'
    ? '\n\n## 新規依存が必要になった場合\n' +
        '- worktree の依存ツリーは共有リンクです。`pnpm install` / `pnpm add` / `npm i` / `yarn add` は形を変えても拒否されます。`package.json` を編集しても何もインストールされません。\n' +
        '- 既に入っているバイナリは `ls node_modules/.bin` で確認し `pnpm exec <tool>` で使ってください。\n' +
        '- 本当に未宣言のパッケージが要る場合は、パッケージ名・版・必要な理由を事実として最終サマリ（verify）に記録し、それが無くても可能な範囲を完了させてください。'
    : '\n\n## When a new dependency is needed\n' +
        '- The worktree dependency tree is a shared link. `pnpm install` / `pnpm add` / `npm i` / `yarn add` are rejected in any shape; editing `package.json` installs nothing.\n' +
        '- Check installed binaries with `ls node_modules/.bin` and run them via `pnpm exec <tool>`.\n' +
        '- If a genuinely undeclared package is required, record its name, version, and why it is needed as a plain fact in your final summary (verify), and complete everything that does not need it.';
}

/**
 * Guidance for when the pre-execution hook refuses a prisma operation.
 *
 * Task 1420: a chain was refused, but the incident log cut it at 200 chars, so which prisma
 * step it contained is unknown (presumed generate/db push/migrate). Task 1347 is a separate
 * case: it was refused for reading the generated client under the primary checkout.
 * Conditional wording keeps this from misleading tasks whose own tree allows these.
 *
 * @param language - Output language. / 出力言語
 * @returns Guidance block with leading blank line. / 先頭に空行を持つ案内ブロック
 */
export function buildPrismaOperationGuidance(language: 'ja' | 'en'): string {
  return language === 'ja'
    ? '\n\n## prisma 操作が拒否された場合\n' +
        '- 実行前フックが `prisma generate` / `prisma db push` / `prisma migrate`（`db:prepare` 含む）を拒否した場合、または worktree の依存が共有リンクの場合は、これらを実行しないでください。連鎖コマンドは一部が該当するだけで全体が拒否されるため、分けて実行してください。\n' +
        '- `prisma validate` と `prisma format` は拒否されません。対象プロジェクト自身の規則が worktree でのスキーマ編集を許す場合を除き、worktree でスキーマや migration を作らないでください。\n' +
        '- 生成クライアントの内容を見たいときは、primary や `node_modules/.prisma` を読まず、`schema.prisma` 本体を読んでください。\n' +
        '- 必要なスキーマ変更と migration の内容を verify に記録し、適用とクライアント再生成はメインチェックアウトでユーザーが行うものとしてください。\n' +
        // NOTE: task 2225 was denied on `db:prepare:postgres-init` and then patched the generated SQL with the edit tool.
        '- 例外（初期化SQLの再生成）: 対象リポジトリに `rapitas-backend/scripts/generate-sqlite-init-sql.cjs` と `generate-postgres-init-sql.cjs` がある場合、`src/generated/*-init-sql.ts` の再生成は `db:prepare:*` ではなく、`rapitas-backend` で `node scripts/generate-sqlite-init-sql.cjs` と `node scripts/generate-postgres-init-sql.cjs` を直接実行してください。`prisma generate` と `db push` を含まないため、禁じられた再試行にはあたりません。生成ファイルは編集ツールで書き換えず、失敗した場合はエラーを verify に記録してください。'
    : '\n\n## When a prisma operation is rejected\n' +
        '- If the pre-execution hook rejects `prisma generate` / `prisma db push` / `prisma migrate` (including `db:prepare`), or the worktree dependencies are a shared link, do not run them. A chained command is rejected as a whole when any part matches, so run the parts separately.\n' +
        '- `prisma validate` and `prisma format` are not rejected. Do not edit the Prisma schema or create migrations in the worktree unless the target project own rules allow it.\n' +
        '- To inspect the generated client, read `schema.prisma` itself, not the primary checkout or `node_modules/.prisma`.\n' +
        '- Record the needed schema change and migration in verify; applying it and regenerating the client is left to the user in the main checkout.\n' +
        '- Exception (regenerating init SQL): If the target repository has `rapitas-backend/scripts/generate-sqlite-init-sql.cjs` and `generate-postgres-init-sql.cjs`, regenerate `src/generated/*-init-sql.ts` not with `db:prepare:*` but by running `node scripts/generate-sqlite-init-sql.cjs` and `node scripts/generate-postgres-init-sql.cjs` directly in `rapitas-backend`. They run no `prisma generate` or `db push`, so this is not a forbidden retry. Do not change the generated files with the edit tool; if a script fails, record the error in verify.';
}

/**
 * The plan section of the implementer prompt: heading, the line identifying
 * the saved approved version (planIdentityLine), then the plan itself.
 *
 * @param header - Section heading / 見出し
 * @param plan - plan.md content / plan.md の内容
 * @param language - Output language / 出力言語
 * @returns The section, starting with a blank line / 空行から始まるセクション
 */
export function buildPlanSection(header: string, plan: string, language: 'ja' | 'en'): string {
  return `\n\n${header}\n\n${planIdentityLine(plan, language)}\n\n${plan}`;
}
