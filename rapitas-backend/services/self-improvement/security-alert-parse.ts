/**
 * security-alert-parse
 *
 * Reads gh's code-scanning and Dependabot alert JSON into SecurityAlert values:
 * severity mapping, sanitising of external strings and shape validation.
 * Not responsible for the filing rules (security-alert-tasks.ts).
 */
import type { AlertSource, ParseResult, SecurityAlert, Severity } from './security-alert-tasks';

const TOKEN_MAX_LEN = 120;

type Json = Record<string, unknown>;

function obj(v: unknown): Json | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : null;
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

/**
 * Restricts an external string to `[A-Za-z0-9._-/@:]` and bounds its length.
 *
 * External text ends up in an instruction an autonomous agent follows, so only
 * identifier-like characters are allowed through.
 *
 * @param value - Raw text / 外部由来の文字列
 * @param maxLen - Length bound / 長さの上限
 * @returns Sanitized text / 正規化した文字列
 */
export function sanitizeToken(value: string, maxLen: number): string {
  return value
    .normalize('NFKC')
    .replace(/\\/g, '/')
    .replace(/[^A-Za-z0-9._\-/@:]+/g, '-')
    .slice(0, maxLen);
}

/**
 * Collapses both APIs' severity vocabularies onto critical/high/medium/low.
 *
 * @param alert - Raw alert JSON / 生のアラート
 * @param source - API it came from / 取得元
 * @returns Normalized severity; anything unknown becomes `low` like the watcher / 深刻度
 */
export function severityOf(alert: unknown, source: AlertSource): Severity {
  const a = obj(alert) ?? {};
  const rule = obj(a.rule);
  const advisory = obj(a.security_advisory);
  const raw =
    source === 'dependabot'
      ? advisory?.severity
      : (rule?.security_severity_level as unknown) || rule?.severity;
  const s = String(raw ?? '').toLowerCase();
  if (s === 'critical') return 'critical';
  if (s === 'high' || s === 'error') return 'high';
  if (s === 'medium' || s === 'moderate' || s === 'warning') return 'medium';
  return 'low';
}

function parseOne(source: AlertSource, raw: unknown): SecurityAlert | null {
  const a = obj(raw);
  if (!a || typeof a.number !== 'number') return null;
  const createdAt = new Date(String(a.created_at ?? ''));
  if (Number.isNaN(createdAt.getTime())) return null;
  const severity = severityOf(a, source);
  if (source === 'code-scanning') {
    const ruleId = str(obj(a.rule)?.id);
    const loc = obj(obj(a.most_recent_instance)?.location);
    const path = str(loc?.path);
    if (!ruleId || !path) return null;
    const line = typeof loc?.start_line === 'number' ? loc.start_line : 0;
    return {
      source,
      number: a.number,
      severity,
      createdAt,
      key: `code-scanning:${sanitizeToken(ruleId, TOKEN_MAX_LEN).toLowerCase()}`,
      label: sanitizeToken(ruleId, TOKEN_MAX_LEN),
      location: `${sanitizeToken(path, TOKEN_MAX_LEN)}:${line}`,
      fixVersion: null,
    };
  }
  const dep = obj(a.dependency);
  const name = str(obj(dep?.package)?.name);
  const manifest = str(dep?.manifest_path);
  if (!name || !manifest) return null;
  const fix = str(obj(obj(a.security_vulnerability)?.first_patched_version)?.identifier);
  const pkg = sanitizeToken(name, TOKEN_MAX_LEN);
  const path = sanitizeToken(manifest, TOKEN_MAX_LEN);
  return {
    source,
    number: a.number,
    severity,
    createdAt,
    key: `dependabot:${pkg.toLowerCase()}@${path.toLowerCase()}`,
    label: pkg,
    location: path,
    fixVersion: fix ? sanitizeToken(fix, 40) : null,
  };
}

/**
 * Validates and reduces a gh API response. A shape that is not an array of
 * well-formed alerts is a failure, never "no alerts".
 *
 * @param source - API the response came from / 取得元
 * @param raw - Parsed JSON / 解析済みの応答
 * @returns The alerts, or the reason the response is unusable / 結果
 */
export function parseAlerts(source: AlertSource, raw: unknown): ParseResult {
  if (!Array.isArray(raw)) return { ok: false, reason: `${source}: response is not an array` };
  const alerts: SecurityAlert[] = [];
  for (const item of raw) {
    const parsed = parseOne(source, item);
    if (!parsed) return { ok: false, reason: `${source}: unexpected alert shape` };
    alerts.push(parsed);
  }
  return { ok: true, alerts };
}

/**
 * Splits `gh api --paginate` output (one JSON array per page, concatenated)
 * into the alerts of all pages.
 *
 * Anything that is not a sequence of arrays — `{}`, an error object, empty
 * output, a truncated page — throws, so a malformed reply can never pass as
 * "no alerts". Brackets inside strings are respected.
 *
 * @param raw - gh stdout / gh の標準出力
 * @returns Items of every page in order / 全ページの要素
 * @throws {Error} When the output is not a sequence of JSON arrays / 配列の並びでないとき
 */
export function parseGhPaginated(raw: string): unknown[] {
  const text = raw.trim();
  if (text.length === 0) throw new Error('gh returned no output');
  const items: unknown[] = [];
  let i = 0;
  while (i < text.length) {
    if (text[i] !== '[') throw new Error('gh output is not a sequence of JSON arrays');
    let depth = 0;
    let inString = false;
    let end = -1;
    for (let j = i; j < text.length; j++) {
      const c = text[j];
      if (inString) {
        if (c === '\\') j += 1;
        else if (c === '"') inString = false;
      } else if (c === '"') inString = true;
      else if (c === '[') depth += 1;
      else if (c === ']' && --depth === 0) {
        end = j;
        break;
      }
    }
    if (end < 0) throw new Error('gh output ends inside a JSON array');
    const page: unknown = JSON.parse(text.slice(i, end + 1));
    if (!Array.isArray(page)) throw new Error('gh page is not an array');
    items.push(...page);
    i = end + 1;
    while (i < text.length && /\s/.test(text[i])) i += 1;
  }
  return items;
}
