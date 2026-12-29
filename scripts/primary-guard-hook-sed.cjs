'use strict';
/**
 * primary-guard-hook-sed
 *
 * Recognises a `sed` command whose script is only `s` commands and blanks that script in the
 * resolved form, so `../` inside its strings is not read as a path. Not responsible for the
 * verdict: anything not provably s-only is returned unchanged and judged as before (fail closed).
 */

/**
 * One token: a double-quoted (no expansion, no `\"`), single-quoted or bare word.
 * Backslashes survive here because this runs on the raw command, before path normalization.
 */
const TOKEN = /\s*("(?:[^"\\$`]|\\[^"\\$`\n])*"|'[^'$`]*'|[^\s"'$`<>*?[\]]+)(?=\s|$)/y;
/** Options that take no operand; `-e` takes the script, `-i[suffix]` edits in place. */
const PLAIN_OPTION = /^-(?:i[\w.]*|n|r|E)$/;
const SCRIPT_OPTION = '-e';
const FLAGS = /[gipI0-9]*/y;

/**
 * Index of the next unescaped `delimiter` at or after `from`; -1 when absent or a newline comes first.
 *
 * @param body - Script text / スクリプト本文
 * @param from - Start index / 開始位置
 * @param delimiter - The s command delimiter / 区切り文字
 * @returns Index or -1 / 位置または -1
 */
function findDelimiter(body, from, delimiter) {
  for (let i = from; i < body.length; i += 1) {
    if (body[i] === '\n') return -1;
    if (body[i] === '\\') {
      i += 1;
      if (body[i] === '\n') return -1;
    } else if (body[i] === delimiter) return i;
  }
  return -1;
}

/**
 * True when the script is a non-empty `;`/newline separated list of `s` commands.
 *
 * @param body - Script text without the surrounding quotes / 引用符を除いた本文
 * @returns Whether it is s-only with flags g, i, I, p or digits / s のみか
 */
function isSubstituteOnly(body) {
  let i = 0;
  let count = 0;
  for (;;) {
    while (i < body.length && /[\s;]/.test(body[i])) i += 1;
    if (i >= body.length) return count > 0;
    const delimiter = body[i + 1];
    if (body[i] !== 's' || !delimiter || /[\w\s\\]/.test(delimiter)) return false;
    const patternEnd = findDelimiter(body, i + 2, delimiter);
    const replacementEnd = patternEnd < 0 ? -1 : findDelimiter(body, patternEnd + 1, delimiter);
    if (replacementEnd < 0) return false;
    FLAGS.lastIndex = replacementEnd + 1;
    i = replacementEnd + 1 + FLAGS.exec(body)[0].length;
    while (i < body.length && /[ \t]/.test(body[i])) i += 1;
    if (i < body.length && body[i] !== ';' && body[i] !== '\n') return false;
    count += 1;
  }
}

/**
 * Replaces the script word of an s-only `sed` segment with `""`; otherwise returns it as is.
 *
 * @param segment - One raw (not yet normalized) command segment / 正規化前のセグメント
 * @returns The segment with the script blanked, or the same string when not provably safe / 空にしたセグメントまたは元のまま
 */
function blankSafeSedScript(segment) {
  const tokens = [];
  TOKEN.lastIndex = 0;
  let end = 0;
  for (let match = TOKEN.exec(segment); match; match = TOKEN.exec(segment)) {
    const start = match.index + match[0].length - match[1].length;
    tokens.push({ text: match[1], start, end: start + match[1].length });
    end = TOKEN.lastIndex;
  }
  if (segment.slice(end).trim() || !tokens.length) return segment;
  if (!/^sed(?:\.exe)?$/i.test(tokens[0].text)) return segment;
  const scripts = [];
  let explicit = false;
  let positionalFirst = false;
  for (let i = 1; i < tokens.length; i += 1) {
    const word = tokens[i].text;
    // The shell strips quotes, so a quoted `-e`/`-s` is still an option; do not guess, refuse.
    if (/^["']-/.test(word)) return segment;
    if (word === SCRIPT_OPTION) {
      explicit = true;
      i += 1;
      if (!tokens[i]) return segment;
      scripts.push(tokens[i]);
    } else if (word.startsWith('-')) {
      if (!PLAIN_OPTION.test(word)) return segment;
    } else if (!explicit && !scripts.length) {
      scripts.push(tokens[i]);
      positionalFirst = true;
    }
  }
  // NOTE: a `-e` after a positional word makes that word a file operand, not the script; do not blank it.
  if (!scripts.length || (explicit && positionalFirst)) return segment;
  for (const script of scripts) {
    const quote = /^["']/.test(script.text) ? script.text[0] : '';
    const body = quote ? script.text.slice(1, -1) : script.text;
    if (quote && (script.text.length < 2 || script.text.at(-1) !== quote)) return segment;
    // A bare script's backslash is a shell escape we do not model.
    if (!quote && body.includes('\\')) return segment;
    if (!isSubstituteOnly(body)) return segment;
  }
  let out = segment;
  for (const script of [...scripts].sort((a, b) => b.start - a.start)) {
    out = `${out.slice(0, script.start)}""${out.slice(script.end)}`;
  }
  return out;
}

module.exports = { blankSafeSedScript, isSubstituteOnly };
