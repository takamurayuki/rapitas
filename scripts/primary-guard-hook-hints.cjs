'use strict';
/**
 * primary-guard-hook-hints
 *
 * Extra deny-message text for the guard hook. Not responsible for any allow/deny
 * decision: it only words the reason after the classifier has already denied.
 */

// Tools whose quoted program text (sed script, jq filter, awk/perl source, `node -e` / `python -c`
// code) can hold a `../` that the path scanner reads as a relative path.
// Matched only in command position (line start or after a separator), so a path element such as
// `perl-cache` or `node_modules/.bin/node-x` never counts; node needs an eval flag, python needs -c.
// NOTE: node/python added in task 2208 — task 2195 and 2202 rewrote import paths through `node -e`.
const QUOTING_TOOL =
  /(?:^|[\s;&|(])(?:(?:sed|jq|awk|perl)(?=\s)|node(?:\.exe)?(?:\s+-\S+)*?\s+(?:-e|--eval|-p|--print)(?=[\s"'=])|(?:python3?|py)(?:\.exe)?(?:\s+-\S+)*?\s+-c(?=[\s"']))/i;

// NOTE: names the cause and one next step. Only the Edit tool is offered because no shell
// rewrite that keeps `../` in a quoted program is known to pass the classifier (task 2162).
const QUOTED_DOTDOT_HINT =
  ' Cause: a `../` inside the quoted program of sed/jq/awk/perl, `node -e` or `python -c` (for example an import path in an s command or in a string you replace) is read as a relative path out of your worktree, and a variable file operand such as "$f" makes the command impossible to prove safe. Next step: edit files inside your worktree with the Edit tool (old_string/new_string, relative path) instead of a shell or interpreter rewrite (do not move the same rewrite into a script file either); do not retry the same rewrite with different quoting or another tool.';

/**
 * Extra sentence for a denial caused by a quoted `../` in a text-rewriting tool.
 *
 * @param command - The denied command / 拒否されたコマンド
 * @param viaRelative - True when only the resolved relative form was denied / 相対パス由来の拒否か
 * @returns Text to append to the deny reason, or '' / 追記する文面（無ければ空文字）
 */
function quotedDotDotHint(command, viaRelative) {
  if (!viaRelative || typeof command !== 'string' || command === '') return '';
  return QUOTING_TOOL.test(command) ? QUOTED_DOTDOT_HINT : '';
}

// Only the two script names that regenerate committed init SQL; `db:push` and friends get no exception.
const INIT_SQL_SCRIPT = /\bdb:prepare:(?:sqlite|postgres-init)\b/i;

// NOTE: must state that the direct run is not a retry — task 2225 read `Do not retry in another
// shape.` as covering the generator too and patched the generated files with the edit tool.
const INIT_SQL_HINT =
  ' Exception for init SQL only: if you were regenerating src/generated/*-init-sql.ts and this repository has rapitas-backend/scripts/generate-sqlite-init-sql.cjs and generate-postgres-init-sql.cjs, running the generator script directly is the correct step, not a forbidden retry. Bash: `(cd rapitas-backend && node scripts/generate-sqlite-init-sql.cjs)` and `(cd rapitas-backend && node scripts/generate-postgres-init-sql.cjs)`. PowerShell: `Push-Location rapitas-backend -ErrorAction Stop; try { node scripts/generate-sqlite-init-sql.cjs; node scripts/generate-postgres-init-sql.cjs } finally { Pop-Location }`. These run no prisma generate or db push; both stay forbidden. Do not edit the generated files yourself; if a script fails, record the error in verify.md. No part of the rejected call ran, so run its other parts separately.';

/**
 * Extra text for a prisma denial of an init SQL regeneration script.
 *
 * @param command - The denied command / 拒否されたコマンド
 * @param kind - Denial kind from the classifier / 分類器が返した拒否種別
 * @returns Text to append to the deny reason, or '' / 追記する文面（無ければ空文字）
 */
function initSqlHint(command, kind) {
  if (kind !== 'prisma' || typeof command !== 'string') return '';
  return INIT_SQL_SCRIPT.test(command) ? INIT_SQL_HINT : '';
}

// NOTE: added in task 2364 — task 2362 had a heredoc append and a `node -e` in one call, redid only
// the latter after the denial and tested without the appended cases. Keep the word `quoted` and any
// absolute path out: existing tests assert both are absent from non-quoting denials.
const NOT_RUN_HINT =
  ' No part of this rejected call ran, including the parts before and after the rejected one (for example heredoc appends, formatting and tests). Do not assume any of them took effect: run each part you still need again as its own call, and replace only the rejected part with an allowed form inside your task worktree.';

/**
 * Extra text saying the whole denied call never ran.
 *
 * @param kind - Denial kind from the classifier / 分類器が返した拒否種別
 * @returns Text to append to the deny reason, or '' / 追記する文面（無ければ空文字）
 */
function notRunHint(kind) {
  return kind === 'primary_mutation' ? NOT_RUN_HINT : '';
}

/**
 * All command-dependent text appended to a deny reason.
 *
 * @param command - The denied command / 拒否されたコマンド
 * @param kind - Denial kind from the classifier / 分類器が返した拒否種別
 * @param viaRelative - True when only the resolved relative form was denied / 相対パス由来の拒否か
 * @returns Text to append to the deny reason, or '' / 追記する文面（無ければ空文字）
 */
function commandHint(command, kind, viaRelative) {
  return quotedDotDotHint(command, viaRelative) + notRunHint(kind) + initSqlHint(command, kind);
}

module.exports = { quotedDotDotHint, notRunHint, initSqlHint, commandHint };
