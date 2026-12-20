/**
 * dependency-fix-version
 *
 * Version and patched-range arithmetic for the dependency security fix: semver
 * parsing, the 0.x-aware compatibility bucket, strict range parsing, and
 * picking the lowest fixing version. Not responsible for scene decisions;
 * those live in dependency-fix-plan.cjs.
 */
// No leading zeros: '01' and '1' would otherwise be the same number but different text.
const VERSION_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z.-]+)?$/;

/**
 * Parse a plain semver string.
 *
 * @param {unknown} v - Version text / バージョン文字列
 * @returns {{major:number, minor:number, patch:number, pre:boolean}|null} Parsed or null / 解析結果
 */
function parseVersion(v) {
  // Strict: a string of exactly X.Y.Z[-pre]; no trim, no coercion, no build metadata.
  const m = typeof v === 'string' ? VERSION_RE.exec(v) : null;
  if (!m) return null;
  // Components beyond 2^53-1 round in Number and would make distinct majors look equal.
  if (![m[1], m[2], m[3]].every((x) => Number.isSafeInteger(+x))) return null;
  return { major: +m[1], minor: +m[2], patch: +m[3], pre: Boolean(m[4]) };
}

/**
 * Numeric comparison (7.3.10 > 7.3.8).
 *
 * @param {ReturnType<typeof parseVersion>} a - Left / 左辺
 * @param {ReturnType<typeof parseVersion>} b - Right / 右辺
 * @returns {number} Negative, zero or positive / 比較結果
 */
function compareVersions(a, b) {
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch;
}

/**
 * Compatibility bucket: a 0.x version treats the minor as the major.
 *
 * @param {NonNullable<ReturnType<typeof parseVersion>>} v - Parsed version / 解析済み版
 * @returns {string} Bucket key / 区分キー
 */
function bucketOf(v) {
  return v.major === 0 ? `0.${v.minor}` : String(v.major);
}

/**
 * Strictly parse a patched-versions range (`||` alternatives of space-separated
 * `>=`, `<`, `<=` comparators). Anything else makes the whole range unreadable,
 * so a half-understood range never yields an automatic bump.
 *
 * @param {string} range - e.g. ">=6.4.2 <7 || >=7.3.8" / 修正版の範囲
 * @returns {{op:string, v:NonNullable<ReturnType<typeof parseVersion>>, text:string}[][]|null} Alternatives or null / 解析結果
 */
function parseRange(range) {
  if (typeof range !== 'string') return null;
  const alts = [];
  for (const part of range.split('||')) {
    const tokens = part.trim().split(/\s+/).filter(Boolean);
    if (!tokens.length) return null;
    const alt = [];
    for (const t of tokens) {
      const m = /^(>=|<=|<)(.+)$/.exec(t);
      const v = m ? parseVersion(m[2]) : null;
      // NOTE: a prerelease bound sorts below its release but compareVersions ignores the
      // tag, so such ranges cannot be evaluated safely; treat them as unreadable (-> issue).
      if (!m || !v || v.pre) return null;
      alt.push({ op: m[1], v, text: m[2] });
    }
    alts.push(alt);
  }
  return alts;
}

const satisfies = (v, alt) =>
  alt.every((c) => {
    const d = compareVersions(v, c.v);
    return c.op === '>=' ? d >= 0 : c.op === '<=' ? d <= 0 : d < 0;
  });

/**
 * Pick the lowest fixed version in the same bucket as the installed one.
 * On failure it still reports the lowest known fix above the installed
 * version (`knownFix`) so the issue can show it.
 *
 * @param {string|null|undefined} installed - Installed version / 入っている版
 * @param {string|null|undefined} patchedRange - e.g. ">=6.4.2 <7 || >=7.3.8" / 修正版の範囲
 * @returns {{ok:true, minVersion:string}|{ok:false, reason:string, knownFix:string|null}} Same-major fix or the reason there is none / 結果
 */
function pickSameMajorFix(installed, patchedRange) {
  const no = (reason, knownFix = null) => ({ ok: false, reason, knownFix });
  if (!installed) return no('installed-version-unknown');
  if (!patchedRange) return no('fix-version-unknown');
  const inst = parseVersion(installed);
  if (!inst || inst.pre) return no('installed-version-unusable');
  const alts = parseRange(patchedRange);
  if (!alts) return no('fix-version-unparseable');
  const key = bucketOf(inst);
  let best = null;
  let known = null;
  for (const alt of alts) {
    for (const c of alt) {
      if (c.op !== '>=' || c.v.pre || compareVersions(c.v, inst) <= 0 || !satisfies(c.v, alt)) {
        continue;
      }
      if (!known || compareVersions(c.v, known.v) < 0) known = c;
      if (bucketOf(c.v) === key && (!best || compareVersions(c.v, best.v) < 0)) best = c;
    }
  }
  if (best) return { ok: true, minVersion: best.text };
  return no('fix-crosses-major-or-not-above-installed', known ? known.text : null);
}

/**
 * Lowest single version in the installed bucket that satisfies EVERY range.
 * The minimum of an intersection of unions is always some alternative's `>=`
 * bound, so those bounds are the only candidates worth testing.
 *
 * @param {string} installed - Installed version / 入っている版
 * @param {string[]} ranges - Patched ranges of every advisory on the package / 全通知の修正範囲
 * @returns {string|null} Version text, or null when no one version fixes all / 全てを直す版
 */
function pickJointFix(installed, ranges) {
  const inst = parseVersion(installed);
  const parsed = ranges.map(parseRange);
  if (!inst || inst.pre || parsed.some((a) => !a)) return null;
  const key = bucketOf(inst);
  let best = null;
  for (const alts of parsed) {
    for (const alt of alts) {
      for (const c of alt) {
        if (c.op !== '>=' || c.v.pre || bucketOf(c.v) !== key || compareVersions(c.v, inst) <= 0) {
          continue;
        }
        const fixesAll = parsed.every((a) => a.some((x) => satisfies(c.v, x)));
        if (fixesAll && (!best || compareVersions(c.v, best.v) < 0)) best = c;
      }
    }
  }
  return best ? best.text : null;
}

module.exports = { parseVersion, compareVersions, bucketOf, pickSameMajorFix, pickJointFix };
