/**
 * plan-deviation/declaration-parser
 *
 * Extracts the structured plan declaration (files / commands / externalHosts)
 * from plan.md. The `json:plan-declaration` fence wins; without one, only
 * `files` is filled from the 変更予定ファイル section — commands and hosts
 * are never guessed. Decides the 『計画が曖昧』 state. Pure functions only.
 */
import { createHash } from 'crypto';
import { extractPlanDeclaredFiles } from '../plan-declared-files';
import type { ParsedDeclaration, PlanDeclaration } from './types';

/** Fence info string planners are instructed to emit. */
export const PLAN_DECLARATION_FENCE = 'json:plan-declaration';

const FENCE_RE = /```json:plan-declaration[^\n]*\n([\s\S]*?)```/;

/** Example fence embedded in the planner guidance (parses as a valid declaration). */
const EXAMPLE_FENCE =
  '```json:plan-declaration\n' +
  '{"version":1,"files":["rapitas-backend/services/foo/foo-service.ts","rapitas-backend/services/foo/new-folder/*"],"commands":["bun","git"],"externalHosts":[]}\n' +
  '```';

// NOTE: A fence body, not a second fence — a plan copying two fences loses the declaration.
const NO_CHANGE_EXAMPLE_BODY =
  '`{"version":1,"files":[],"repositoryChanges":"none","commands":["curl"],"externalHosts":[]}`';

/**
 * Planner instruction asking for the declaration fence (ja/en). Lives next to
 * the parser so the prompt and the parser never disagree on the fence shape.
 */
export const PLAN_DECLARATION_GUIDANCE: Readonly<Record<'ja' | 'en', string>> = {
  ja:
    '## 計画宣言（必須・機械可読）\n' +
    'plan.md に次の形式の `json:plan-declaration` フェンスを1個だけ含めてください。実行時の操作はこの宣言と照合され、逸脱タイムラインに表示されます。\n' +
    '- `files`: 実際に追加・変更するファイルを1つずつ書く（1件以上。0件だと「計画が曖昧」として判定に使われません）。今あるフォルダの `**` や `*.ts` のようなパターン、フォルダ全体の指定は使わないでください。まだ無いフォルダを作り、ファイル名が決まらないときに限り `<新フォルダ>/*` を認めます。今あるファイルを30件より多く覆うパターンがある計画は差し戻されます\n' +
    '- `commands`: 実行予定のコマンド名（引数は書かない）\n' +
    '- `"externalHosts"`: HTTP 通信する外部ホスト（localhost は不要。サブドメインは `*.example.com`）\n\n' +
    EXAMPLE_FENCE +
    '\n\n調査・集計・報告だけで、リポジトリのファイルを1件も追加・変更・削除しない計画に限り、上のフェンスの中で `files` を空にして `"repositoryChanges":"none"` を書いてください（verify.md などのワークフロー成果物は `files` に書きません）。この宣言がある計画は並行の重なり判定を受けません。1件でも変更するなら書かないでください。`files` との併記や、フェンスが2個以上ある計画では無効です。フェンスの中身の例: ' +
    NO_CHANGE_EXAMPLE_BODY +
    '\n\n受入基準を意図的に対象外とする場合のみ、`json:out-of-scope-criteria` フェンスを1個だけ追加できます（例: ```json:out-of-scope-criteria {"version":1,"criteria":[{"id":3,"reason":"懸念#9903で追跡"}]}```）。`id` は受入条件の番号、`reason` は必須です。文言での縮小は認められません。',
  en:
    '## Plan declaration (REQUIRED, machine-readable)\n' +
    'Include exactly one `json:plan-declaration` fence in plan.md. Runtime operations are checked against it and shown on the deviation timeline.\n' +
    '- `files`: list each file you will actually add or modify, one by one (at least one; zero makes the plan "ambiguous" and it is not used for judging). Do not use patterns over existing folders (`**`, `*.ts`) or whole directories. Only for a folder that does not exist yet, when file names are undecided, `<new-folder>/*` is allowed. A plan with a pattern covering more than 30 existing files is sent back\n' +
    '- `commands`: command names you will run (no arguments)\n' +
    '- `"externalHosts"`: external hosts contacted over HTTP (localhost not needed; use `*.example.com` for subdomains)\n\n' +
    EXAMPLE_FENCE +
    '\n\nOnly for a plan that adds, modifies and deletes no repository file at all (investigation, aggregation, reporting), leave `files` empty inside the fence above and write `"repositoryChanges":"none"` (workflow artifacts such as verify.md do not go in `files`). A plan declaring this skips the parallel overlap judgement. Omit it if even one file changes. It is not honoured next to listed `files` or when the plan has two or more fences. Example fence body: ' +
    NO_CHANGE_EXAMPLE_BODY +
    '\n\nOnly when deliberately excluding an acceptance criterion, add exactly one `json:out-of-scope-criteria` fence (e.g. ```json:out-of-scope-criteria {"version":1,"criteria":[{"id":3,"reason":"tracked in concern #9903"}]}```). `id` is the criterion number and `reason` is required. Wording-based scope reduction is not honoured.',
};

/** Keep only non-empty trimmed strings, de-duplicated in order. */
function toStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const v of value) {
    if (typeof v !== 'string') continue;
    const s = v.trim();
    if (s && !out.includes(s)) out.push(s);
  }
  return out;
}

/**
 * Remove commas that directly precede `]` or `}` outside string literals.
 *
 * @param text - Fence body / フェンス本文
 * @returns The body without trailing commas / 末尾カンマを除いた本文
 */
function stripTrailingCommas(text: string): string {
  let out = '';
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (ch === '\\') {
        out += text[i + 1] ?? '';
        i++;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ',') {
      const rest = text.slice(i + 1).trimStart();
      if (rest.startsWith(']') || rest.startsWith('}')) continue;
    }
    out += ch;
  }
  return out;
}

/**
 * JSON.parse that also accepts trailing commas, reporting when it had to.
 *
 * NOTE: TempoRaid tasks 1411 and 1403 (2026-11-23) ended their files array
 * with `"docs/design.md",`. Strict parsing dropped the whole fence and the
 * scope check fell back to the prose section, judging against a different
 * list than the declared one. A trailing comma is the only leniency: any
 * other syntax error still rejects the fence.
 *
 * Exported so the declaration rewrite (plan-declaration-add) reads a fence with
 * exactly the same leniency.
 *
 * @param body - Fence body / フェンス本文
 * @param warnings - Receives a note when a trailing comma was tolerated / 警告の追加先
 * @returns The parsed value / 解析結果
 * @throws {SyntaxError} The body is not JSON / JSON でない場合
 */
export function parseFenceJson(body: string, warnings: string[]): unknown {
  try {
    return JSON.parse(body);
  } catch (strictErr) {
    const relaxed = stripTrailingCommas(body);
    if (relaxed === body) throw strictErr;
    const value: unknown = JSON.parse(relaxed);
    warnings.push(`${PLAN_DECLARATION_FENCE} block had a trailing comma; read it anyway`);
    return value;
  }
}

/** Whether a prose line leaves an HTML comment open (a `<!--` in inline code does not). */
function opensComment(line: string): boolean {
  const bare = line.replace(/(`+).*?\1/g, '');
  return bare.lastIndexOf('<!--') > bare.lastIndexOf('-->');
}

/**
 * Bodies of the declaration fences markdown would render as such. Text that only
 * mentions or quotes the opener (inline, in a comment, in another code block, in
 * a quote) is not one.
 */
function declarationBlocks(planContent: string): string[] {
  const bodies: string[] = [];
  let open: { marker: string; declares: boolean; lines: string[] } | null = null;
  let inComment = false;
  for (const line of planContent.split(/\r?\n/)) {
    if (inComment) {
      inComment = !line.includes('-->') || opensComment(`<!--${line}`);
    } else if (open) {
      const end = line.trimEnd();
      // A declaration may glue its closer to the JSON, as FENCE_RE always allowed.
      const closes = open.declares
        ? end.endsWith(open.marker)
        : /^ {0,3}(`+|~+)$/.exec(end)?.[1].startsWith(open.marker);
      if (!closes) open.lines.push(line);
      else {
        if (open.declares) bodies.push([...open.lines, end.replace(/`+$/, '')].join('\n'));
        open = null;
      }
    } else {
      // A backtick opener whose info holds a backtick is an inline code span.
      const fence = /^ {0,3}(?:(`{3,})([^`]*)|(~{3,})(.*))$/.exec(line);
      if (!fence) inComment = opensComment(line);
      else {
        const marker = fence[1] ?? fence[3];
        const declares = !!fence[1] && fence[2].startsWith(PLAN_DECLARATION_FENCE);
        open = { marker, declares, lines: [] };
      }
    }
  }
  return bodies;
}

/**
 * The no-change flags of a fence. Honoured only for the exact value, an empty or
 * omitted `files` and a single declaration fence.
 */
function readNoChangeFlags(
  raw: Record<string, unknown>,
  fences: number,
  warnings: string[],
): Pick<PlanDeclaration, 'noRepoChange' | 'noRepoChangeConflict'> {
  if (raw.repositoryChanges !== 'none') return {};
  const noFiles = raw.files === undefined || (Array.isArray(raw.files) && raw.files.length === 0);
  if (noFiles && fences === 1) return { noRepoChange: true };
  warnings.push('"repositoryChanges":"none" ignored: it needs no files and exactly one fence');
  return { noRepoChangeConflict: true };
}

/** Parse the fence body; null when absent or invalid (with a warning pushed). */
function readFence(planContent: string, warnings: string[]): PlanDeclaration | null {
  const blocks = declarationBlocks(planContent);
  // NOTE: The loose match stays as the fallback so an oddly placed fence is still read for
  // its files; it just cannot declare "no change".
  const body = blocks[0] ?? FENCE_RE.exec(planContent)?.[1];
  if (body === undefined) return null;
  try {
    const raw = parseFenceJson(body, warnings) as Record<string, unknown> | null;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      warnings.push(`${PLAN_DECLARATION_FENCE} block is not a JSON object`);
      return null;
    }
    return {
      version: 1,
      files: toStringList(raw.files),
      commands: toStringList(raw.commands),
      externalHosts: toStringList(raw.externalHosts).map((h) => h.toLowerCase()),
      ...readNoChangeFlags(raw, blocks.length, warnings),
    };
  } catch (err) {
    warnings.push(
      `${PLAN_DECLARATION_FENCE} block could not be parsed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}

/**
 * Parse plan.md into a declaration and decide whether it is too vague to judge.
 *
 * @param planContent - plan.md text / plan.md の内容
 * @returns Declaration, its source, the ambiguous flag (files.length === 0) and warnings
 *   / 宣言・取得元・曖昧フラグ（変更ファイル0件）・警告
 */
export function parsePlanDeclaration(planContent: string | null | undefined): ParsedDeclaration {
  const warnings: string[] = [];
  const text = planContent ?? '';
  const fenced = text ? readFence(text, warnings) : null;
  if (fenced) {
    return { declaration: fenced, source: 'fence', ambiguous: fenced.files.length === 0, warnings };
  }
  const files = extractPlanDeclaredFiles(text);
  const declaration: PlanDeclaration = { version: 1, files, commands: [], externalHosts: [] };
  return {
    declaration,
    source: files.length > 0 ? 'fallback' : 'none',
    ambiguous: files.length === 0,
    warnings,
  };
}

/**
 * Short stable hash identifying a declaration (recorded in audits).
 *
 * @param declaration - Parsed declaration / 宣言
 * @returns First 16 hex chars of sha256 / sha256 先頭16桁
 */
export function hashDeclaration(declaration: PlanDeclaration): string {
  const canonical = JSON.stringify({
    files: declaration.files,
    commands: declaration.commands,
    externalHosts: declaration.externalHosts,
  });
  return createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}
