/**
 * declaration-addition
 *
 * Judges the files a person asks to add to an approved plan's declaration and
 * rewrites the `json:plan-declaration` fence. Pure functions only: reading and
 * saving the plan, and resuming the task, belong to the route handler.
 */
import {
  PLAN_DECLARATION_FENCE,
  parseFenceJson,
  parsePlanDeclaration,
} from '../plan-deviation/declaration-parser';
import { normalizePath } from '../plan-deviation/glob-match';
import { declarationCovers, namesOneFile } from '../protected-declaration-scope';

/** Why one requested path is refused. */
export type PathRejectionReason =
  | 'not_a_string'
  | 'empty'
  | 'invalid_characters'
  | 'glob'
  | 'absolute_path'
  | 'directory'
  | 'no_separator'
  | 'invalid_segment'
  | 'schema_path'
  | 'not_a_file';

/** A refused entry, as the caller wrote it. */
export interface PathRejection {
  file: unknown;
  reason: PathRejectionReason;
}

// NOTE: Case-insensitive because the tamper check compares paths that way.
const SCHEMA_PATH_RE = /(^|\/)prisma\/schema\//i;
// A backtick would break the markdown fence the path is written into.
const INVALID_CHARS_RE = /[\u0000-\u001f\u007f`]/;

const toSlashes = (raw: string) =>
  raw
    .replace(/\\/g, '/')
    .trim()
    .replace(/^(\.\/)+/, '');

function judge(path: string): PathRejectionReason | null {
  if (!path) return 'empty';
  if (INVALID_CHARS_RE.test(path)) return 'invalid_characters';
  if (/[*?{]/.test(path)) return 'glob';
  if (path.startsWith('/') || /^[a-z]:/i.test(path)) return 'absolute_path';
  if (path.endsWith('/')) return 'directory';
  if (!path.includes('/')) return 'no_separator';
  if (path.split('/').some((s) => s === '' || s === '.' || s === '..')) return 'invalid_segment';
  if (SCHEMA_PATH_RE.test(path)) return 'schema_path';
  return namesOneFile(path) ? null : 'not_a_file';
}

/**
 * Accept only paths that each name one repository file. One bad entry refuses
 * the whole request, so a partial addition never resumes the task.
 *
 * @param files - Requested entries. / 指定されたパス
 * @returns Normalized, case-folded unique paths, or every refused entry
 *   / 正規化済みのパス、または拒否した指定と理由の全件
 */
export function validateAdditionPaths(
  files: readonly unknown[],
): { ok: true; files: string[] } | { ok: false; rejected: PathRejection[] } {
  const accepted = new Map<string, string>();
  const rejected: PathRejection[] = [];
  for (const file of files) {
    if (typeof file !== 'string') {
      rejected.push({ file, reason: 'not_a_string' });
      continue;
    }
    const path = toSlashes(file);
    const reason = judge(path);
    if (reason) rejected.push({ file, reason });
    else if (!accepted.has(path.toLowerCase())) accepted.set(path.toLowerCase(), path);
  }
  return rejected.length > 0
    ? { ok: false, rejected }
    : { ok: true, files: [...accepted.values()] };
}

/** Whether the declaration already covers a file, matched as the tamper check matches it. */
function isDeclared(file: string, declared: readonly string[]): boolean {
  const full = normalizePath(file);
  const inPackage = full.replace(/^rapitas-[^/]+\//, '');
  return declared.some((d) => declarationCovers(full, d) || declarationCovers(inPackage, d));
}

/** The plan with `added` appended to the fence opening at `start`, or null when unreadable there. */
function rewriteFenceAt(planContent: string, start: number, added: string[]): string | null {
  const match = /^```json:plan-declaration[^\n]*\n([\s\S]*?)```/.exec(planContent.slice(start));
  if (!match) return null;
  const body = match[1];
  try {
    const raw = parseFenceJson(body, []) as Record<string, unknown> | null;
    if (!raw || !Array.isArray(raw.files)) return null;
    const json = body.trim();
    const next = { ...raw, files: [...raw.files, ...added] };
    const eol = body.includes('\r\n') ? '\r\n' : '\n';
    const written = JSON.stringify(next, null, json.includes('\n') ? 2 : 0).replace(/\n/g, eol);
    const bodyStart = start + match[0].length - '```'.length - body.length;
    const jsonStart = bodyStart + body.indexOf(json);
    return planContent.slice(0, jsonStart) + written + planContent.slice(jsonStart + json.length);
  } catch {
    // Not JSON at this opener (a quoted or broken block) — the caller tries the next one.
    return null;
  }
}

const same = (a: readonly string[], b: readonly string[]) =>
  JSON.stringify(a) === JSON.stringify(b);

/**
 * Append files to the plan's declaration. A plan without a readable fence that
 * lists files is refused: a declaration is never created here.
 *
 * @param planContent - plan.md text. / 計画本文
 * @param files - Paths already accepted by {@link validateAdditionPaths}. / 検査済みのパス
 * @returns The new text with what was added and what was already covered, or `ok:false`
 *   / 追記後の本文と追加分・宣言済み分、読めなければ ok:false
 */
export function addFilesToDeclaration(
  planContent: string,
  files: readonly string[],
): { ok: true; content: string; added: string[]; alreadyDeclared: string[] } | { ok: false } {
  const parsed = parsePlanDeclaration(planContent);
  const { declaration } = parsed;
  if (parsed.source !== 'fence' || declaration.files.length === 0) return { ok: false };

  const alreadyDeclared = files.filter((f) => isDeclared(f, declaration.files));
  const added = files.filter((f) => !alreadyDeclared.includes(f));
  if (added.length === 0) return { ok: true, content: planContent, added, alreadyDeclared };

  // NOTE: The opener may also appear in quoted examples. Only the rewrite that the
  // parser itself reads back as "old files + added" is the real declaration.
  const opener = '```' + PLAN_DECLARATION_FENCE;
  for (let at = planContent.indexOf(opener); at >= 0; at = planContent.indexOf(opener, at + 1)) {
    const content = rewriteFenceAt(planContent, at, added);
    if (content === null) continue;
    const after = parsePlanDeclaration(content).declaration;
    if (
      same(after.files, [...declaration.files, ...added]) &&
      same(after.commands, declaration.commands) &&
      same(after.externalHosts, declaration.externalHosts)
    ) {
      return { ok: true, content, added, alreadyDeclared };
    }
  }
  return { ok: false };
}
