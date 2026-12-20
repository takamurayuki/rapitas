#!/usr/bin/env node
'use strict';

// PreToolUse guard: keeps a worktree-bound agent's Bash/PowerShell from touching
// the primary checkout, Prisma generation, or backend processes. A quality
// guard against the observed incident (ci_repair ran `cd <primary> && git pull
// && bun run db:prepare:sqlite`), not a shell sandbox — `sh -c`/variable
// expansion can still evade it; worktree isolation stays the real boundary.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MAX_COMMAND_CHARS = 200;

/** Lowercase, forward-slash form with `/c/x` rewritten to `c:/x`. */
function normalizePaths(text) {
  return String(text)
    .toLowerCase()
    .replace(/\\/g, '/')
    .replace(/(^|[\s"'=(;&|])\/([a-z])\//g, '$1$2:/');
}

/** Primary checkout root: explicit env first, else the parent of `.worktrees/`. */
function resolvePrimaryRoot(env, projectDir) {
  if (env.RAPITAS_PRIMARY_ROOT) return env.RAPITAS_PRIMARY_ROOT;
  const norm = normalizePaths(projectDir || '');
  const idx = norm.indexOf('/.worktrees/');
  return idx > 0 ? String(projectDir).replace(/\\/g, '/').slice(0, idx) : null;
}

const MUTATION =
  /\bgit\s+(?:-c\s+\S+\s+)?(?:pull|push|fetch|checkout|switch|reset|merge|rebase|commit|add|stash|clean|restore|cherry-pick|apply|am|branch|tag|worktree)\b|\b(?:bun|bunx|npm|npx|pnpm|yarn)\b|\bprisma\b|\b(?:rm|mv|cp|mkdir|rmdir|del|touch|sed|remove-item|move-item|copy-item|new-item|set-content|add-content|out-file|clear-content)\b|(?:^|[^-\w])>{1,2}(?!&)/i;
const PRISMA = /\bprisma\s+(?:generate|db\s+push|migrate)\b|\bdb:(?:prepare|generate|push)\b/i;
const PROC_KILL = /\b(?:stop-process|taskkill|pkill|killall)\b/i;
// Package installers rewrite the node_modules tree that every worktree shares
// with the primary checkout through junctions (2026-09-24, task 1055: a pnpm
// install inside a worktree re-pointed 60 primary symlinks at the worktree
// path; 2026-09-02: a worktree pnpm exec purged the primary tree). Agents
// never install — dependency changes are the operator's job in primary.
// `run`/`exec`/`test`/`x`/`dlx`/`create` subcommands are script runners, never
// installers, so they are excluded before scanning the (up to three) leading
// options/args (`pnpm -C rapitas-frontend install`, `npm --prefix x ci`).
// `bun pm cache` only touches bun's global download cache, never the shared
// node_modules tree, so it is excluded too (task 1086: `bun pm cache rm` was
// misclassified as package_install because bare `rm` matches the verb list).
// The skipped leading tokens must stay inside ONE command segment: `\S+` also
// matched across `;`/`&&`/`|`, so `bun ./probe.ts; rm -f ./probe.ts` was read as
// "bun … rm" and denied (2026-10-08, same class as task 1086's `bun pm cache rm`).
// A version pin (`npx pnpm@10.34.9 install`) is the same manager: without the optional
// `@<version>` the rule did not see the name and the install ran (task 2033, 2026-12-20).
const PACKAGE_INSTALL =
  /\b(?:npm|pnpm|yarn|bun)(?:@[^\s;&|]+)?\s+(?!(?:run|exec|test|x|dlx|create)\b)(?!pm\s+cache\b)(?:[^\s;&|]+\s+){0,3}?(?:install|i|ci|add|remove|rm|uninstall|un|update|up|upgrade|dedupe|prune|link|unlink|rebuild|import)\b(?!\s*:)/i;
// Anything that can turn quoted text into executed code: nested shells, eval, command
// substitution, backticks, or interpreters fed by a pipe.
const EXEC_INDIRECTION =
  /\b(?:sh|bash|zsh|dash|cmd|pwsh|powershell|eval|iex|invoke-expression|xargs|source|exec|env|node|python\d?|start-process|invoke-command)\b/i;
const SUBSTITUTION = /\$\(|`/;
const QUOTED_SPAN = /"(?:\\.|[^"\\])*"|'[^']*'/g;
const REDIRECT = /(?:^|[^-\w])>{1,2}(?!&)/;
// One pipeline segment that only inspects: navigation, read-only git verbs
// (`git branch` only in its listing forms — `git branch foo` creates), and
// listing/reading tools. `find` is excluded once it can act (-exec/-delete/-ok/-fprint*).
const READ_ONLY_SEGMENT =
  /^(?:(?:cd|chdir|pushd|set-location|sl)\s+\S+|git\s+(?:(?:status|log|diff|show|rev-parse|ls-files|describe|blame|remote|worktree\s+list)\b(?![^\n]*--output)|branch(?:\s+(?:--list|--show-current|-[avr]+|--contains\s+\S+))*\s*$)|(?:ls|dir|cat|head|tail|wc|grep|rg|type|test|gci|gc|sls|get-childitem|get-content|select-string)(?:\s|$)|find(?![^\n]*\s-(?:exec|execdir|ok|okdir|delete|fprint\w*)\b)(?:\s|$))/;

/**
 * True when every pipeline segment only inspects (no writes, redirects,
 * substitution, or interpreters). Deliberately conservative: anything not on
 * the allow-list is treated as a potential mutation.
 *
 * @param code - Normalized command text / 正規化済みコマンド
 * @returns Whether the command is read-only inspection / 読み取り専用か
 */
function isReadOnlyInspection(code) {
  if (SUBSTITUTION.test(code) || EXEC_INDIRECTION.test(code) || REDIRECT.test(code)) return false;
  const segments = code
    .split(/&&|\|\||[;|\n]/)
    .map((s) => s.trim().replace(/^(?:\w+=\S*\s+)+/, ''))
    .filter(Boolean);
  return segments.length > 0 && segments.every((s) => READ_ONLY_SEGMENT.test(s));
}

/**
 * True when the command really names a process-killing tool. Words that appear only inside
 * quoted arguments (`grep -n "taskkill" f`, printf data) are data, not commands.
 * Fails closed: indirection, a quoted command word, or an unterminated quote keeps the denial.
 *
 * @param code - Command text with prose stripped / prose 除去済みコマンド
 * @returns Whether a kill tool is (potentially) executed / kill が実行されうるか
 */
function hasProcessKill(code) {
  if (!PROC_KILL.test(code)) return false;
  if (SUBSTITUTION.test(code)) return true;
  // rg --pre/--hostname-bin execute their (usually quoted) argument, so a kill word inside it is code.
  // Only the option's own argument is executed; `rg --pre cat 'pkill' .` searches for the word.
  for (const m of code.matchAll(EXEC_OPTION_ARG_RE)) if (PROC_KILL.test(m[1])) return true;
  let quotedCommandWord = false;
  const rest = code.replace(QUOTED_SPAN, (span, offset) => {
    // A quoted word at command position ('taskkill' /F, & "pkill") is still executed.
    if (/(?:^|[;&|(\n])\s*$/.test(code.slice(0, offset))) quotedCommandWord = true;
    return '""';
  });
  // Interpreter names only count outside quotes: "Bash" inside a JSON string is data.
  // The exec option's own argument was already checked above; the flag's mere
  // presence must not turn a quoted search word (`rg --pre cat 'pkill' .`) into
  // a denial — that is exactly the scoping the test at :280 pins down.
  return quotedCommandWord || EXEC_INDIRECTION.test(rest) || PROC_KILL.test(rest);
}

/** The port whose listener is the agent's own lifeline and must never be killed. */
const BACKEND_PORT = 3001;

/** Targets a process by NAME rather than by PID — unenumerable, so never allowed. */
const KILL_BY_NAME = /(?:\/IM\b|-Name\b|-InputObject\b|\b(?:pkill|killall)\b|\|\s*stop-process)/i;
/** `taskkill /PID 123`, `//PID 123`, `/pid:123`, `-PID 123`. */
const KILL_PID_FLAG = /[/-]{1,2}pid[:\s]\s*(\d{1,10})/gi;
/** `Stop-Process -Id 123` or `-Id 123,456`. */
const KILL_ID_FLAG = /-id[:\s]\s*([\d,\s]{1,64})/gi;

/**
 * The PIDs an explicit kill command names, or null when it does not name any.
 *
 * NOTE: This exists because the blanket denial caused the outage it was meant to
 * prevent. On 2026-10-10 a verification agent started a generated project's
 * server, tried to kill it by PID, was refused — and that survivor held the
 * rapitas backend's INHERITED port-3001 listen handle (it was a descendant of
 * the backend through the agent's shell). When the backend later force-exited,
 * the handle kept a ghost LISTEN alive whose accept queue filled, refusing every
 * connection to 3001 across three further restarts. Killing that one process
 * cleared it instantly. An agent must be able to clean up what it started.
 *
 * @param code - Prose-stripped command / prose 除去済みコマンド
 * @returns Explicit PIDs, or null when the command targets by name / 明示PID、名前指定なら null
 */
function extractKillPids(code) {
  // Quoted spans are data (`grep "taskkill /PID 1"`), never the target list.
  const bare = code.replace(QUOTED_SPAN, '""');
  if (KILL_BY_NAME.test(bare)) return null;
  const pids = new Set();
  for (const m of bare.matchAll(KILL_PID_FLAG)) pids.add(Number(m[1]));
  for (const m of bare.matchAll(KILL_ID_FLAG)) {
    for (const part of m[1].split(',')) {
      const n = Number(part.trim());
      if (Number.isInteger(n) && n > 0) pids.add(n);
    }
  }
  return pids.size > 0 ? [...pids] : null;
}

/**
 * PIDs currently listening on the backend port, or null when that cannot be
 * determined — the caller must then refuse, since an unknown listener set makes
 * every kill potentially fatal to the agent's own connection.
 *
 * @returns Listening PIDs or null / LISTEN 中の PID、判定不能なら null
 */
function resolveBackendListenerPids() {
  try {
    const out = require('node:child_process').execFileSync('netstat', ['-ano'], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
    });
    const pids = new Set();
    for (const line of out.split('\n')) {
      if (!/LISTENING/i.test(line)) continue;
      if (!new RegExp(`:${BACKEND_PORT}\\s`).test(line)) continue;
      const pid = Number(line.trim().split(/\s+/).pop());
      if (Number.isInteger(pid) && pid > 0) pids.add(pid);
    }
    return [...pids];
  } catch {
    return null; // fail CLOSED
  }
}

/**
 * Root of the rapitas checkout that owns this hook, with any `.worktrees/<name>`
 * suffix stripped so a worktree's own copy still resolves to the shared tree.
 *
 * Derived from the script's location rather than from `projectDir`: an agent
 * working on a DIFFERENT repository gets this hook injected by
 * agent-guard-settings, and there `projectDir` names that other project.
 *
 * @returns Normalized rapitas root / 正規化済み rapitas ルート
 */
function guardRepoRoot() {
  const self = normalizePaths(path.resolve(__dirname, '..'));
  const idx = self.indexOf('/.worktrees/');
  return idx > 0 ? self.slice(0, idx) : self;
}

/** True when `dir` is `root` or sits below it. Both must be normalized. */
function isWithin(dir, root) {
  return !!dir && !!root && (dir === root || dir.startsWith(`${root}/`));
}

/**
 * True when a `node_modules` between `cwd` and its checkout root is a link.
 *
 * `scripts/setup-worktree.cjs` links the main checkout's tree in with
 * `symlinkSync(..., 'junction')`, which lstat reports as a symbolic link on
 * Windows as well as POSIX (measured 2026-10-08). A link there is the actual
 * hazard the installer rule guards: writing through it rewrites the tree the
 * project root and every sibling worktree share.
 *
 * @param cwd - Shell working directory / シェルの作業ディレクトリ
 * @returns Whether an installer here would write through a link / リンク経由で書き換えるか
 */
function hasLinkedNodeModules(cwd) {
  let dir = cwd;
  for (let depth = 0; depth < 8; depth += 1) {
    try {
      if (fs.lstatSync(path.join(dir, 'node_modules')).isSymbolicLink()) return true;
    } catch {
      /* no node_modules at this level — keep walking up */
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return false;
}

/**
 * Whether a dependency-mutating command would act on a link-shared tree.
 *
 * The prisma and package_install rules exist for checkouts whose node_modules /
 * generated dirs are shared by link (task 1055: a worktree `pnpm install`
 * re-pointed 60 primary symlinks; 2026-09-02: a worktree `pnpm exec` purged the
 * primary tree). Applied unconditionally they also blocked the FIRST setup of an
 * unrelated generated project, which cannot be worked around from anywhere:
 * tasks 1152/1153 (2026-10-08) left `C:\Projects\temporaid` with zero
 * dependencies and no lockfile, so every gate reported "unverified" and verify
 * bounced forever. Measured there: the worktree's node_modules was a real
 * directory, shared with nothing.
 *
 * Fails CLOSED — an unknown cwd, anything inside or naming the rapitas
 * checkout, and any ancestor node_modules link all count as shared.
 *
 * @param code - Prose-stripped command / prose 除去済みコマンド
 * @param ctx - `{ cwd, guardRepoRoot }` / 作業ディレクトリと rapitas ルート
 * @returns Whether the shared-tree hazard is present / 共有ツリーの危険があるか
 */
function sharesDependencyTree(code, ctx) {
  const rapitas = ctx.guardRepoRoot || guardRepoRoot();
  const cwd = ctx.cwd ? normalizePaths(ctx.cwd) : '';
  if (!cwd) return true;
  if (isWithin(cwd, rapitas)) return true;
  const escaped = rapitas.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (new RegExp(`${escaped}(?![\\w.-])`).test(normalizePaths(code))) return true;
  return hasLinkedNodeModules(ctx.cwd);
}

/**
 * Whether a kill command names only PIDs that hold no backend listener.
 *
 * Fails CLOSED on every uncertainty: a kill that targets by name, one that
 * names no PID at all, and an undeterminable listener set all return false.
 *
 * @param code - Prose-stripped command / prose 除去済みコマンド
 * @param ctx - May carry `protectedPids` (tests inject it) / `protectedPids` を持てる
 * @returns true only when every named PID is safe to kill / 全対象が安全な場合のみ true
 */
function killTargetsOnlyUnprotectedPids(code, ctx) {
  const pids = extractKillPids(code);
  if (!pids) return false;
  const protectedPids =
    ctx && 'protectedPids' in ctx ? ctx.protectedPids : resolveBackendListenerPids();
  if (!Array.isArray(protectedPids)) return false; // unresolvable → refuse
  return pids.every((pid) => !protectedPids.includes(pid));
}

/** A `..` that is a whole path segment (not `a..b` or `{1..5}`). */
const DOTDOT_SEGMENT = /(?:^|\/)\.\.(?:\/|$)/;
/** A quoted span, or a run of characters up to the next one that ends a path word. */
const PATH_TOKEN = new RegExp(`${QUOTED_SPAN.source}|[^\\s"'=;&|()<>\`,{}]+`, 'g');
/** What may be glued before a path: `file:`, `-path:`, `-t..`, `-d@..`; `c:` is a drive. */
const PATH_PREFIX =
  /^(?:-[\w-]+:|[a-z][\w+.-]+:|-{1,2}[\w-]*?@?(?=\.{1,2}(?:\/|$))|[@+!^*?:[\]]+(?=\.{1,2}(?:\/|$)))?/;
/** Upper bound of tracked directories; chained `cd`s could otherwise double them without end. */
const MAX_CWDS = 512;
/** Stands for "too many to track": every `..` path then counts as reaching primary. */
const ANY_CWD = '*';
const CD_VERB = /^(?:cd|chdir|pushd|set-location|sl|push-location)$/;
const CD_PREFIX = /^(?:[{}!]|try|finally|then|do|else|if|while|time|command|builtin|[a-z_]\w*=.*)$/;

const GIT_COMMIT = /\bgit\s+(?:-c\s+\S+\s+)?commit\b/;
/** `-m` / `-am` / `--message` values; a double-quoted one with a substitution is executed. */
const COMMIT_MESSAGE =
  /(\s(?:-[a-z]*m|--message)(?:\s+|=)?)(?:"(?:\\.|(?!\$\()[^"\\`])*"|'[^']*')/g;

/** Join a normalized absolute directory and a relative path without going above the root. */
function resolveFrom(base, rel) {
  const root = /^(?:[a-z]:)?\/?/.exec(base)[0];
  const parts = base.slice(root.length).split('/').filter(Boolean);
  for (const segment of rel.split('/')) {
    if (segment === '..') parts.pop();
    else if (segment && segment !== '.') parts.push(segment);
  }
  return root + parts.join('/');
}

/** True when `target` is in the primary checkout but not inside one of its worktrees. */
function reachesPrimary(target, primary) {
  return isWithin(target, primary) && !target.startsWith(`${primary}/.worktrees/`);
}

/**
 * Absolute form of a relative `..` path, preferring a candidate that reaches primary.
 * Returns null for anything that cannot (or need not) be resolved.
 */
function resolvePath(rel, cwds, primary) {
  if (!DOTDOT_SEGMENT.test(rel) || /^(?:\/|~|[a-z]:)|[$%`]/.test(rel)) return null;
  if (cwds.includes(ANY_CWD)) return primary;
  const targets = cwds.map((cwd) => resolveFrom(cwd, rel));
  return targets.find((t) => reachesPrimary(t, primary)) ?? targets[0] ?? null;
}

/**
 * True when a quoted span holding spaces reads as a command or a list of arguments rather
 * than one path.
 *
 * @param body - Text between the quotes / 引用符の中身
 * @returns Whether its content shows it is not a single path / 単一のパスでないか
 */
function isCommandString(body) {
  return MUTATION.test(body) || SUBSTITUTION.test(body) || /[;&|<>]|\s\.\.(?:[/\s]|$)/.test(body);
}

/**
 * The resolved body of a quoted span that is one path, or null to resolve it word by word
 * (which keeps verbs such as `rm`). Where the command can execute quoted text, the whole
 * reading is used only when it reaches primary, so neither reading hides the other.
 */
function resolveQuotedPath(body, cwds, primary, runsText) {
  if (!/\s/.test(body) || isCommandString(body)) return null;
  const target = resolvePath(body, cwds, primary);
  const onePath =
    !runsText || /^(?:\/|~|[a-z]:)/.test(body) || (target && reachesPrimary(target, primary));
  // Splitting one path at its spaces would invent paths it does not name.
  return onePath ? (target ?? body) : null;
}

/** Replace every relative `..` path in one command segment. */
function resolveWords(segment, cwds, primary, runsText) {
  return segment.replace(PATH_TOKEN, (token) => {
    if (token[0] === '"' || token[0] === "'") {
      const body = token.slice(1, -1);
      const inner =
        resolveQuotedPath(body, cwds, primary, runsText) ??
        resolveWords(body, cwds, primary, runsText);
      return token[0] + inner + token[0];
    }
    const prefix = PATH_PREFIX.exec(token)[0];
    const target = resolvePath(token.slice(prefix.length), cwds, primary);
    return target ? prefix + target : token;
  });
}

/** Deduplicate. Past the bound nothing is dropped silently: the set becomes `ANY_CWD`. */
function uniqueCwds(list) {
  const unique = [...new Set(list)];
  return unique.length > MAX_CWDS || unique.includes(ANY_CWD) ? [ANY_CWD] : unique;
}

/**
 * The directory-changing verb of a segment and, for `cd`, its destination argument.
 *
 * @param segment - One command segment without comments / コメントを除いた1区切り
 * @returns `{ verb, target }` or null / 移動でなければ null
 */
function parseMove(segment) {
  const tokens = segment.match(/[{}!]|(?:"[^"]*"|'[^']*'|[^\s"'<>{}!])+/g) || [];
  let i = 0;
  while (i < tokens.length && CD_PREFIX.test(tokens[i])) i += 1;
  const verb = tokens[i];
  if (verb === 'popd' || verb === 'pop-location') return { verb: 'popd' };
  if (!CD_VERB.test(verb || '')) return null;
  for (i += 1; i < tokens.length && /^-./.test(tokens[i]); i += 1) {
    if (/^-(?:erroraction|ea|stackname)$/.test(tokens[i])) i += 1;
  }
  return { verb, target: (tokens[i] || '').replace(/["']/g, '') };
}

/** Split into segments at shell separators that are outside quotes and comments. */
function splitSegments(text) {
  const segments = [];
  let start = 0;
  let commentAt = -1;
  const cut = (end, separator) => {
    const body = text.slice(start, end);
    const code = commentAt < 0 ? body : text.slice(start, commentAt);
    segments.push({ body, code, separator });
    start = end + separator.length;
    commentAt = -1;
  };
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (commentAt >= 0 && ch !== '\n') continue;
    if (ch === '"' || ch === "'") {
      const close = text.indexOf(ch, i + 1);
      if (close > i) i = close; // an unterminated quote is an ordinary character
    } else if (ch === '#' && /^$|[\s;&|(]/.test(text[i - 1] || '')) {
      commentAt = i;
    } else if ((ch === '&' || ch === '|') && text[i + 1] === ch) {
      cut(i, ch + ch);
      i += 1;
    } else if (
      /[;\n|()]/.test(ch) ||
      (ch === '&' && !/[<>]/.test(`${text[i - 1]}${text[i + 1]}`))
    ) {
      cut(i, ch); // `2>&1` and `&>` are redirects, not separators
    }
  }
  cut(text.length, '');
  return segments;
}

/**
 * Rewrite relative `..` paths to absolute ones, following `cd` through the command.
 * Where success of a `cd` is unknown, every possible directory is kept; an unresolvable
 * destination (`cd "$D"`) contributes none.
 *
 * @param code - Prose-stripped command / prose 除去済みコマンド
 * @param cwd - Shell working directory / シェルの作業ディレクトリ
 * @param primaryRoot - Primary checkout root / primary checkout のルート
 * @returns Rewritten normalized command, or null when nothing was resolved / 解決なしなら null
 */
function resolveRelativePaths(code, cwd, primaryRoot) {
  if (!cwd || !primaryRoot || !code.includes('..')) return null;
  const start = normalizePaths(cwd);
  if (!/^(?:[a-z]:)?\//.test(start)) return null;
  const primary = normalizePaths(primaryRoot).replace(/\/+$/, '');
  const text = normalizePaths(code.replace(/\\["']|\\(?=\r?\n)/g, ' ')).replace(
    /(^|[;&|({\n]\s*)(cd|chdir)(?=\.\.)/g,
    '$1$2 ',
  );
  const runsText = EXEC_INDIRECTION.test(text.replace(QUOTED_SPAN, '""'));
  const enter = (dir, target) => (dir === ANY_CWD ? dir : resolveFrom(dir, target));
  let cur = [start];
  let skipped = []; // where a broken `&&` chain may have left the shell
  let held = []; // success side of `||`, rejoined after the right side
  let pushed = [];
  const subshells = [];
  let changed = false;
  let out = '';
  for (const { body, code: live, separator } of splitSegments(text)) {
    // Every message is data, not only the first one stripProse blanks. Blanked for this
    // resolved form only, so the verdict on the command as written is unaffected.
    const scanned = GIT_COMMIT.test(live) ? body.replace(COMMIT_MESSAGE, '$1""') : body;
    const resolved = resolveWords(scanned, cur, primary, runsText);
    changed = changed || resolved !== scanned;
    out += resolved + separator;
    const move = parseMove(live);
    if (move?.verb === 'popd') {
      skipped = uniqueCwds([...skipped, ...cur]);
      cur = uniqueCwds([...cur, ...pushed]);
    } else if (move) {
      const { verb, target } = move;
      if (verb === 'pushd' || verb === 'push-location') pushed = uniqueCwds([...pushed, ...cur]);
      skipped = uniqueCwds([...skipped, ...cur]);
      if (!target || /^[-~]|[$%`]/.test(target)) cur = [];
      else if (/^(?:[a-z]:|\/)/.test(target)) {
        const root = /^(?:[a-z]:)?\/?/.exec(target)[0];
        cur = [resolveFrom(root, target.slice(root.length))];
      } else cur = uniqueCwds(cur.map((dir) => enter(dir, target)));
    }
    if (separator === '(') {
      subshells.push(cur);
    } else if (separator === ')') {
      // PowerShell parentheses keep the location, so merge rather than restore.
      cur = uniqueCwds([...cur, ...(subshells.pop() || [])]);
    } else if (separator === '&&' || separator === '') {
      cur = uniqueCwds([...cur, ...held]);
      held = [];
    } else if (separator === '||') {
      const succeeded = uniqueCwds([...cur, ...held]);
      cur = uniqueCwds([...succeeded, ...skipped]);
      held = succeeded;
      skipped = [];
    } else {
      cur = uniqueCwds([...cur, ...held, ...skipped]);
      held = [];
      skipped = [];
    }
  }
  return changed ? out : null;
}

/** Verdicts of the path rule, ordered by strictness. */
const PATH_SEVERITY = { primary_readonly: 1, primary_mutation: 2 };

/**
 * The primary-path rule for one form of the command.
 *
 * @param code - Command text (as written, or with relative paths resolved) / コマンド
 * @param ctx - `{ primaryRoot, cwd }` / 解決済み primary ルートと作業ディレクトリ
 * @returns 'primary_mutation' | 'primary_readonly' | null
 */
function pathKind(code, ctx) {
  const primary = normalizePaths(ctx.primaryRoot).replace(/\/+$/, '');
  const norm = normalizePaths(code).split(`${primary}/.worktrees/`).join('WT/');
  const escaped = primary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Any command after entering the primary checkout is denied: relative-path
  // edits (`cd <primary> && sed -i ...`, `python fix.py`) cannot be enumerated.
  const entersPrimary = new RegExp(
    `\\b(?:cd|chdir|pushd|set-location|sl)\\s+["']?${escaped}(?![\\w.-])`,
  ).test(norm);
  // Still denied (nothing after the cd can be enumerated), but a read-only
  // inspection is not an attempted mutation: filed as one it produced
  // high-severity security tasks for `cd <primary> && git status` (1079/1080,
  // 2026-09-25). The distinct kind lets the incident filer skip it.
  if (entersPrimary) return isReadOnlyInspection(norm) ? 'primary_readonly' : 'primary_mutation';
  const mentionsPrimary = new RegExp(`${escaped}(?![\\w.-])`).test(norm);
  if (mentionsPrimary && MUTATION.test(norm)) return 'primary_mutation';
  // Shell already sitting in the primary checkout: any mutating command is denied.
  const cwd = ctx.cwd ? normalizePaths(ctx.cwd) : '';
  const cwdInPrimary =
    cwd &&
    (cwd === primary || cwd.startsWith(`${primary}/`)) &&
    !cwd.startsWith(`${primary}/.worktrees/`);
  return cwdInPrimary && MUTATION.test(norm) ? 'primary_mutation' : null;
}

/**
 * Classify a command and tell whether only its relative paths gave it away.
 *
 * @param command - Shell command text / シェルコマンド
 * @param ctx - `{ primaryRoot, cwd }` resolved primary checkout / 解決済み primary ルート
 * @returns `{ kind, viaRelative }` / 判定と、相対パスが原因か
 */
function classifyDetailed(command, ctx) {
  const verdict = (kind, viaRelative = false) => ({ kind, viaRelative });
  // Prose (quoted-delimiter heredoc bodies, commit messages) is not executed, so
  // words like "prisma generate" inside it must not trigger a denial.
  const code = stripProse(command);
  const resolved = resolveRelativePaths(code, ctx.cwd, ctx.primaryRoot);
  // Evaluated once: both dependency-tree rules share the same hazard test.
  const sharedTree = sharesDependencyTree(resolved ? `${code}\n${resolved}` : code, ctx);
  if (PRISMA.test(code) && sharedTree) return verdict('prisma');
  if (hasProcessKill(code) && !killTargetsOnlyUnprotectedPids(code, ctx))
    return verdict('process_kill');
  // Quoted occurrences (`grep "pnpm install"`, commit text) are data, not commands.
  if (PACKAGE_INSTALL.test(code.replace(QUOTED_SPAN, '""')) && sharedTree)
    return verdict('package_install');
  if (!ctx.primaryRoot) return verdict(null); // cannot resolve primary → fail open for the path rule
  const written = pathKind(code, ctx);
  // Both forms are judged: resolving alone could loosen `<primary>/x/../.worktrees/y`.
  const relative = resolved ? pathKind(resolved, ctx) : null;
  return (PATH_SEVERITY[relative] || 0) > (PATH_SEVERITY[written] || 0)
    ? verdict(relative, true)
    : verdict(written);
}

/**
 * Classify a command. Returns the incident kind or null when allowed.
 *
 * @param command - Shell command text / シェルコマンド
 * @param ctx - `{ primaryRoot, cwd }` resolved primary checkout / 解決済み primary ルート
 * @returns 'primary_mutation' | 'primary_readonly' | 'prisma' | 'process_kill' | 'package_install' | null
 */
function classify(command, ctx) {
  return classifyDetailed(command, ctx).kind;
}

// `<<<` (here-string) and `1<<2` (shift) are excluded by the lookarounds; anything that still
// mis-parses as a heredoc is caught by the unterminated-body fallback in stripProse.
const HEREDOC_RE = /(?<!<)<<(?!<)-?\s*(?:'([^']+)'|"([^"$`]+)"|\\(\w+)|(\w+))/g;

/**
 * Keep only the parts of an expanding (unquoted-delimiter) heredoc body that the shell executes.
 *
 * @param body - Heredoc body text / heredoc 本文
 * @returns `$(...)` (nested, multi-line) and backtick spans joined by newlines / 実行されるスパン
 */
function extractExpansions(body) {
  const out = [];
  for (let i = 0; i < body.length; i++) {
    if (body[i] === '\\') {
      i++; // an escaped `$` or backtick is literal text
    } else if (body[i] === '$' && body[i + 1] === '(') {
      let depth = 0;
      let j = i + 1;
      for (; j < body.length; j++) {
        if (body[j] === '(') depth++;
        else if (body[j] === ')' && --depth === 0) break;
      }
      out.push(body.slice(i, j + 1));
      i = j;
    } else if (body[i] === '`') {
      const j = body.indexOf('`', i + 1);
      const last = j < 0 ? body.length - 1 : j;
      out.push(body.slice(i, last + 1));
      i = last;
    }
  }
  return out.join('\n');
}

const EXEC_OPTION_RE = /\s--(?:pre|hostname-bin)(?![\w-])/i;
// Captures the argument of --pre/--hostname-bin: quoted (may hold a whole command line) or a bare word.
const EXEC_OPTION_ARG_RE =
  /\s--(?:pre|hostname-bin)(?![\w-])(?:=|\s+)?("(?:\\.|[^"\\])*"|'[^']*'|\S+)/gi;
const SEARCH_VERB_RE = /^(?:grep|egrep|fgrep|rg|select-string|findstr)(?=\s)/i;

/**
 * Blank the literal quoted arguments of read-only search commands (`grep "taskkill" f`).
 *
 * The search term is data, not something executed. Scope is limited to one pipeline
 * segment: a separator ends it, so `grep x; pkill bun` still exposes the kill. Double
 * quotes containing `$(`/backtick (or unterminated) are kept because the shell executes them.
 *
 * @param line - One command line / コマンド1行
 * @returns Line with safe quoted search arguments replaced by empty quotes / 安全な引用を空にした行
 */
function blankSearchArgs(line) {
  let out = '';
  let inSearch = false;
  let atCommandStart = true;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (atCommandStart && !/\s/.test(ch)) {
      atCommandStart = false;
      // rg --pre/--hostname-bin run their argument as a command, so it is code, not a search term.
      if (SEARCH_VERB_RE.test(line.slice(i)) && !EXEC_OPTION_RE.test(line.slice(i)))
        inSearch = true;
    }
    if (/[;&|(`]/.test(ch)) {
      inSearch = false;
      atCommandStart = true;
    }
    if (inSearch && (ch === '"' || ch === "'")) {
      let j = i + 1;
      while (j < line.length && line[j] !== ch) j += ch === '"' && line[j] === '\\' ? 2 : 1;
      const body = line.slice(i + 1, j);
      const closed = j < line.length;
      const executes = ch === '"' && (body.includes('$(') || body.includes('`'));
      if (closed && !executes) {
        out += ch + ch;
        i = j;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

/** Drop literal heredoc bodies and `git commit -m "..."` messages before pattern matching. */
function stripProse(command) {
  const lines = command.split(/\r?\n/);
  const kept = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i++];
    kept.push(line);
    // Quoted (`'EOF'`, `"EOF"`) and backslash-escaped (`\EOF`) delimiters disable expansion;
    // a bare delimiter does not. One line may open several heredocs (`cat <<A <<B`).
    for (const m of line.matchAll(HEREDOC_RE)) {
      const end = m[1] ?? m[2] ?? m[3] ?? m[4];
      let j = i;
      // trim() ends the body no later than the shell would, so code is never skipped.
      while (j < lines.length && lines[j].trim() !== end) j++;
      // Unterminated: not really a heredoc — keep the rest as code (fail closed).
      if (j >= lines.length) break;
      if (m[4] !== undefined) {
        const spans = extractExpansions(lines.slice(i, j).join('\n'));
        if (spans) kept.push(spans);
      }
      i = j + 1;
    }
  }
  return kept
    .map(blankSearchArgs)
    .join('\n')
    .replace(
      /(\bgit\s+commit\b[^\n]*?\s(?:-m|--message)\s+)(?:"(?:\\.|[^"\\])*"|'[^']*')/gi,
      '$1""',
    );
}

/**
 * Append a redacted incident line to the guard NDJSON log.
 *
 * @param incident - `{ kind, command, projectDir }` / 検知内容
 * @param dir - Log directory override / ログディレクトリ
 */
function recordIncident(incident, dir) {
  const logDir =
    dir ||
    process.env.RAPITAS_GUARD_LOG_DIR ||
    path.join(process.env.RAPITAS_DATA_DIR || path.join(os.homedir(), '.rapitas'), 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const taskMatch = /task-(\d+)-/.exec(String(incident.projectDir || '').replace(/\\/g, '/'));
  const redacted = String(incident.command)
    .replace(/((?:token|key|secret|password|database_url)\w*\s*=\s*)\S+/gi, '$1***')
    .slice(0, MAX_COMMAND_CHARS);
  const now = new Date();
  const stamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  fs.appendFileSync(
    path.join(logDir, `guard-incidents-${stamp}.ndjson`),
    JSON.stringify({
      ts: now.toISOString(),
      taskId: taskMatch ? Number(taskMatch[1]) : null,
      kind: incident.kind,
      command: redacted,
    }) + '\n',
  );
}

/**
 * Builds the self-correction hint for primary_mutation denials.
 * Returns '' when the cwd is unknown or sits inside the primary checkout, so the
 * hook never advertises the primary tree as the "correct" place to work.
 *
 * @param cwd - Hook-reported working directory / フックが報告した作業ディレクトリ
 * @param primaryRoot - Primary checkout root, if known / primary checkout のルート
 */
function worktreeHint(cwd, primaryRoot) {
  if (typeof cwd !== 'string' || !cwd.trim()) return '';
  const norm = (p) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const here = norm(cwd);
  if (primaryRoot) {
    const root = norm(primaryRoot);
    const inPrimary = here === root || here.startsWith(root + '/');
    if (inPrimary && !here.startsWith(root + '/.worktrees/')) return '';
  }
  return ` Your working directory is already the task worktree: "${cwd}". Do not cd to an absolute path; run commands from there using relative paths (e.g. grep -rn pattern . or git status) instead.`;
}

/** Appended when only the resolved form was denied. Must not name the primary path. */
const RELATIVE_PATH_HINT =
  ' A relative path (`..`) in this command resolves into the primary checkout from your current directory. Keep every path inside your task worktree: from the worktree root use paths without `..`, and run subfolder commands in a subshell `(cd rapitas-backend && <command>)` so the directory does not carry over.';

/**
 * Pure decision: a deny payload for forbidden commands, otherwise undefined.
 *
 * @param input - Hook stdin payload / フック入力
 * @param ctx - Optional `{ primaryRoot, projectDir }` override / 上書き用コンテキスト
 */
function decision(input, ctx) {
  if (!['Bash', 'PowerShell'].includes(input.tool_name)) return undefined;
  const command = input.tool_input?.command;
  if (typeof command !== 'string') return undefined;
  const projectDir = ctx?.projectDir ?? process.env.CLAUDE_PROJECT_DIR ?? input.cwd ?? '';
  const primaryRoot =
    ctx && 'primaryRoot' in ctx ? ctx.primaryRoot : resolvePrimaryRoot(process.env, projectDir);
  // NOTE: guardRepoRoot is threaded through so tests can pin it; unset, classify
  // falls back to this file's own checkout, which on a CI runner (/home/runner,
  // D:\a\…) is not the C:\Projects\rapitas the fixtures describe (#1367).
  const { kind, viaRelative } = classifyDetailed(command, {
    primaryRoot,
    cwd: ctx?.cwd ?? input.cwd,
    guardRepoRoot: ctx?.guardRepoRoot,
  });
  if (!kind) return undefined;
  const reasons = {
    primary_mutation:
      'Command rejected: it modifies the primary checkout. Work only inside your task worktree; run tests/git there and never cd to the primary repository. To read another task or branch (including a sibling worktree under .worktrees), do not cd there: use `git show origin/<branch>:<path>` or `git grep <pattern> origin/<branch>` from your worktree (run `git fetch origin <branch>` first if the ref is missing). A chain that tries the primary first and falls back to your worktree on failure (`cd <primary> 2>/dev/null; cd <worktree>`) is rejected too: skip the primary attempt and run from your cwd with relative paths. A primary subdirectory is the same: `cd <primary>/rapitas-backend 2>/dev/null; cd <worktree>` is rejected at the first cd. Using the primary as a stepping stone (`cd <primary> && cd .worktrees/<task>/rapitas-backend && ...`) is rejected at the same first cd even though the second cd is relative; to confirm where you are, run `pwd` or `git rev-parse --show-toplevel` in your cwd instead of cd-ing. To run tests the correct form is two steps from your cwd: relative `cd rapitas-backend` then `node ../scripts/run-checked.cjs -- "bun test --isolate <test-file>"`. You never need an absolute path: from your cwd use a relative `cd rapitas-backend`, or stay at the worktree root and run e.g. `npx --no-install prettier --write rapitas-backend/<path>`.' +
      worktreeHint(ctx?.cwd ?? input.cwd, primaryRoot),
    primary_readonly:
      'Command rejected: never cd into the primary checkout, even to inspect it. Read-only git inspection is allowed without entering it (e.g. `git -C <primary-checkout-path> status`); everything else belongs in your task worktree.',
    prisma:
      'Command rejected: prisma generate / db push / migrate (and db:prepare) must not be run by agents here: this checkout shares its dependency tree or generated Prisma client with the project root, so running them rewrites shared files (dev.js does it on startup and it can kill the backend). A chained command is rejected as a whole when ANY part matches, so split it. Not rejected: `prisma validate` and `prisma format`. Instead: do not edit the Prisma schema or write migrations inside this worktree unless the target project own rules allow it; read the schema from schema.prisma itself (never from node_modules/.prisma or a primary checkout path), and record the needed schema change and migration in verify.md, with applying the migration / regenerating the client left to the user in the main checkout. Do not retry in another shape.',
    process_kill:
      "Command rejected: never stop/kill processes (Stop-Process/taskkill/pkill). The backend on port 3001 is the agent's own connection. Do not stop a process you started yourself either; record its PID, command, and start reason in your final report (reflected into verify).",
    // NOTE: must not read as "give up and file a concern" — that is what task
    // 1153 did, bouncing verify forever. node_modules being link-shared means
    // the dependencies are ALREADY resolvable here, so the install is
    // unnecessary rather than merely forbidden; say so and name the check.
    package_install:
      'Command rejected: this checkout shares node_modules with its project root through a link, so an install here would rewrite the tree for the root and every sibling worktree. You do not need to install: the shared tree is already populated — run `ls node_modules/.bin` (PowerShell: `Get-ChildItem node_modules/.bin`) and use the binaries directly (`pnpm exec <tool>` / `npx <tool>` work and are allowed). If a binary really is missing, the environment was not prepared; report that specific missing binary in verify.md rather than attempting an install. Adding a NEW dependency cannot be done from this worktree, and editing package.json to add it does not install anything, so do not add it to the manifest and do not retry in another shape (`pnpm add`, `npm i`, `yarn add`, `--lockfile-only`, `--package-lock-only`, a script that wraps them). Instead state the missing package name and version, and why it is needed, in verify.md as a plain fact, and complete every part of the work that does not need it. A VERSION BUMP of a package already in bun.lock, package-lock.json or pnpm-lock.yaml is done by editing the lockfile, without any package manager: (1) read the old and new version with `curl -s https://registry.npmjs.org/<pkg>/<version>` (PowerShell: `curl.exe`), and if a read fails or its JSON `version` is not the one you asked for, change nothing and report it in verify.md; (2) continue only if dependencies, optionalDependencies, peerDependencies, peerDependenciesMeta, bundleDependencies, bin, engines, os, cpu, libc, license, funding, deprecated and the preinstall/install/postinstall scripts are identical (so that nothing in the lockfile entry except version, URL and integrity would have to change), every dependent range accepts the new version (or `overrides` forces it), and the new version is not already in that lockfile; otherwise change nothing and report it in verify.md; (3) with the file editing tool replace only the old version\'s entries: bun.lock `<pkg>@<version>` and its `sha512-` value; package-lock.json `version`, `resolved` and `integrity` of every matching `node_modules/<pkg>` entry; pnpm-lock.yaml the `packages` and `snapshots` keys, every reference to the old version, and `integrity` (integrity is `dist.integrity`, the URL is `dist.tarball`); (4) if a package.json range must change, change the same dependency range in the lockfile (bun.lock `workspaces`, package-lock.json `packages[""]` or the `packages["<workspace-path>"]` entry, pnpm-lock.yaml the `importers` `specifier`); if a floor must be pinned in `overrides`, add or raise a top-level entry in package.json (pnpm: or pnpm-workspace.yaml; edit the existing entry for that package and major instead of adding a second): package-lock.json never records `overrides`, so never add an `overrides` key to it and only the resolved `node_modules/<pkg>` entries change, while bun.lock and pnpm-lock.yaml mirror it in their top-level `overrides` (pnpm: an overridden direct dependency\'s `specifier` takes the override value); a nested or parent-scoped override (npm nested object, pnpm `parent>child`) is not covered: change nothing and report it in verify.md; (5) check that `git status --short` lists only the lockfile (and the package.json or pnpm-workspace.yaml you changed) and that the old version no longer appears in it. Do not run a frozen install here; CI verifies the lockfile.',
  };
  // Only the two path kinds can be relative; the other rules judge the command as written.
  const hint = viaRelative ? RELATIVE_PATH_HINT : '';
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reasons[kind] + hint,
    },
    _kind: kind,
  };
}

if (require.main === module) {
  let text = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    text += chunk;
  });
  process.stdin.on('end', () => {
    try {
      const input = JSON.parse(text);
      const result = decision(input);
      if (result) {
        const { _kind, ...payload } = result;
        try {
          recordIncident({
            kind: _kind,
            command: input.tool_input.command,
            projectDir: process.env.CLAUDE_PROJECT_DIR || input.cwd,
          });
        } catch {
          // Logging failure must not turn a deny into an allow.
        }
        process.stdout.write(JSON.stringify(payload));
      }
    } catch {
      // Fail open: a broken guard must not halt every agent.
    }
  });
}

module.exports = { decision, classify, recordIncident, resolvePrimaryRoot };
