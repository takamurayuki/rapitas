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
  /(?:^|[\s;&|(])(?:(?:sed|jq|awk|perl)(?=\s)|node(?:\.exe)?(?:\s+--?[\w=.-]+)*?\s+(?:-e|--eval|-p|--print)(?=[\s"'=])|(?:python3?|py)(?:\.exe)?(?:\s+-[\w=.-]+)*?\s+-c(?=[\s"']))/i;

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

module.exports = { quotedDotDotHint };
