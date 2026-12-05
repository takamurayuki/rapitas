/**
 * Prompt Part Metrics
 *
 * Splits an assembled workflow prompt (as stored in `AgentExecution.command`)
 * into named parts using the start-heading table in prompt-part-headings.ts,
 * and reports characters and estimated tokens per part. Pure functions: no
 * I/O, and not wired into any production prompt path.
 */
import { estimateTokens } from './workflow-context-metrics';
import {
  COLD_START_HEADINGS,
  OUTPUT_LANGUAGE_HEADINGS,
  PART_HEADINGS,
  PROMPT_PART_KEYS,
  ROLE_MARKERS,
  SYSTEM_END_MARKERS,
  type PromptPartKey,
} from './prompt-part-headings';

export type { PromptPartKey } from './prompt-part-headings';

/** Shape of a stored prompt. */
export type PromptFormat = 'cli-full' | 'cli-coldstart' | 'api-label' | 'other';

/** Workflow role a prompt was built for. */
export type PromptRole = 'researcher' | 'planner' | 'implementer' | 'verifier';

/** One contiguous slice of the prompt attributed to a part. */
export interface PromptSegment {
  part: PromptPartKey;
  /** Offset of the first character in the original text. */
  start: number;
  /** The exact slice of the original text (concatenating all segments rebuilds it). */
  text: string;
}

/** Size of one part, summed over every segment attributed to it. */
export interface PromptPartSize {
  part: PromptPartKey;
  chars: number;
  estimatedTokens: number;
  /** Number of separate segments merged into this row. */
  occurrences: number;
}

/** Full measurement of one prompt. */
export interface PromptPartMeasurement {
  format: PromptFormat;
  role: PromptRole | null;
  taskId: number | null;
  totalChars: number;
  totalEstimatedTokens: number;
  parts: PromptPartSize[];
}

const API_LABEL = /^\[workflow-(researcher|planner|implementer|verifier)\] /;
const ORIGIN_TASK_ID = /"originTaskId":(\d+)/;
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

interface PromptLine {
  start: number;
  line: string;
}

function startsWithAny(line: string, prefixes: readonly string[]): boolean {
  return prefixes.some((p) => line.startsWith(p));
}

function toLines(text: string): PromptLine[] {
  const lines: PromptLine[] = [];
  for (let start = 0; start < text.length; ) {
    const nl = text.indexOf('\n', start);
    const end = nl === -1 ? text.length : nl;
    // NOTE: Strip only for matching; offsets stay on the original string so CRLF sums still match.
    lines.push({ start, line: text.slice(start, end).replace(/\r$/, '') });
    start = nl === -1 ? text.length : nl + 1;
  }
  return lines;
}

/**
 * Nested model: a fence line with an info string (```bash) inside an open fence
 * opens a nested fence; a bare fence of the same character and at least the
 * innermost opener's length closes the innermost one. Fences still open at the
 * end of the text are never closed, so their lines stay unfenced.
 */
function nestedFenceMask(lines: PromptLine[]): boolean[] {
  const fenced = lines.map(() => false);
  const open: Array<{ at: number; ch: string; len: number }> = [];
  lines.forEach(({ line }, i) => {
    const m = FENCE.exec(line);
    if (!m) return;
    const [, marker, info] = m;
    const inner = open[open.length - 1];
    if (inner && info.trim() === '') {
      if (marker[0] !== inner.ch || marker.length < inner.len) return;
      for (let j = inner.at; j <= i; j++) fenced[j] = true;
      open.pop();
      return;
    }
    open.push({ at: i, ch: marker[0], len: marker.length });
  });
  return fenced;
}

/**
 * Parity model: fence lines toggle. Inside a fence, a registered heading with an
 * even number of fence lines left means the open fence has no closer, so the
 * fence ends there.
 */
function parityFenceMask(lines: PromptLine[]): boolean[] {
  const isFence = lines.map(({ line }) => FENCE.test(line));
  let after = isFence.filter(Boolean).length;
  let inFence = false;
  return lines.map(({ line }, i) => {
    if (isFence[i]) {
      after -= 1;
      inFence = !inFence;
      return true;
    }
    if (inFence && partForLine(line) && after % 2 === 0) inFence = false;
    return inFence;
  });
}

// Headings rapitas emits once, at the top level, from fixed builder text.
const ANCHORS = [OUTPUT_LANGUAGE_HEADINGS, PART_HEADINGS.phaseRules, PART_HEADINGS.filingGuide];

/**
 * Mark the lines inside code fences, so quoted headings do not split the prompt.
 *
 * NOTE: Fences in task descriptions and logs are often cut mid-block, and no
 * single model reads every stored prompt: nesting is needed for the verifier's
 * ```text-inside-```markdown template (stored 8485), but piles up cut ```text
 * logs (stored 9595); parity handles those, but breaks a closed fence followed
 * by an unclosed one. A model that hides every copy of an anchor is wrong for
 * that prompt, so the model that keeps the most anchors visible is used (ties go
 * to the earlier model). When both hide an anchor, its only copies are quoted,
 * so they stay quoted rather than being unmasked.
 */
function fenceMask(lines: PromptLine[]): boolean[] {
  let best: { mask: boolean[]; hidden: number } | null = null;
  for (const model of [nestedFenceMask, parityFenceMask]) {
    const mask = model(lines);
    const hidden = ANCHORS.filter((heads) => {
      const hits = lines.flatMap(({ line }, i) => (startsWithAny(line, heads) ? [i] : []));
      return hits.length > 0 && hits.every((i) => mask[i]);
    }).length;
    if (!best || hidden < best.hidden) best = { mask, hidden };
  }
  return best ? best.mask : [];
}

function hasHeadingLine(text: string, headings: readonly string[]): boolean {
  const lines = toLines(text);
  const fenced = fenceMask(lines);
  return lines.some(({ line }, i) => !fenced[i] && startsWithAny(line, headings));
}

function partForLine(line: string): PromptPartKey | null {
  for (const key of PROMPT_PART_KEYS) {
    if (startsWithAny(line, PART_HEADINGS[key])) return key;
  }
  return null;
}

/**
 * Classify the shape of a stored prompt so callers know whether it can be split.
 *
 * @param text - Stored command text / 保存された指示文
 * @returns The prompt format / 指示文の形式
 */
export function detectPromptFormat(text: string): PromptFormat {
  if (API_LABEL.test(text)) return 'api-label';
  if (hasHeadingLine(text, COLD_START_HEADINGS)) return 'cli-coldstart';
  if (hasHeadingLine(text, OUTPUT_LANGUAGE_HEADINGS) && ORIGIN_TASK_ID.test(text)) {
    return 'cli-full';
  }
  return 'other';
}

/**
 * Detect which workflow role a stored prompt was built for, from the API label
 * or from the phase-rule part.
 *
 * @param text - Stored command text / 保存された指示文
 * @returns The role, or null when no marker is present / 役割。目印が無ければ null
 */
export function detectPromptRole(text: string): PromptRole | null {
  const label = API_LABEL.exec(text);
  if (label) return label[1] as PromptRole;
  // NOTE: Only the phase-rule segments are searched — a plan or research body
  // that quotes a marker made stored execution 9684 (implementer) read as planner.
  const rules = splitPromptIntoParts(text)
    .filter((s) => s.part === 'phaseRules')
    .map((s) => s.text)
    .join('\n');
  for (const marker of ROLE_MARKERS) {
    if (marker.pattern.test(rules)) return marker.role;
  }
  return null;
}

/**
 * Extract the task id embedded in a stored prompt.
 *
 * @param text - Stored command text / 保存された指示文
 * @returns The task id, or null when none is embedded / タスクID。無ければ null
 */
export function extractPromptTaskId(text: string): number | null {
  // NOTE: The filing guide carries the builder's own id; task bodies and plans may
  // quote other tasks' originTaskId earlier in the prompt.
  const guide = splitPromptIntoParts(text)
    .filter((s) => s.part === 'filingGuide')
    .map((s) => s.text)
    .join('\n');
  const origin = ORIGIN_TASK_ID.exec(guide) ?? ORIGIN_TASK_ID.exec(text);
  if (origin) return Number(origin[1]);
  const path = /\/workflow\/tasks\/(\d+)\//.exec(text);
  return path ? Number(path[1]) : null;
}

/**
 * Split a prompt into contiguous segments at registered start headings.
 * Unregistered headings and anything inside code fences stay in the current
 * part; the system part closes only at SYSTEM_END_MARKERS. Every other
 * registered heading starts a new segment, even for the same part, so each one
 * counts as an occurrence. Text before the first registered heading is
 * `unclassified`.
 *
 * @param text - Assembled prompt / 組み立て済みの指示文
 * @returns Segments whose texts concatenate back to `text` / 連結すると元に戻る区間の列
 */
export function splitPromptIntoParts(text: string): PromptSegment[] {
  const lines = toLines(text);
  const fenced = fenceMask(lines);
  const segments: PromptSegment[] = [];
  let current: PromptPartKey = 'unclassified';
  let segStart = 0;
  lines.forEach(({ start, line }, i) => {
    if (fenced[i]) return;
    const part = partForLine(line);
    if (!part) return;
    if (current === 'system' && !startsWithAny(line, SYSTEM_END_MARKERS)) return;
    if (start > segStart) {
      segments.push({ part: current, start: segStart, text: text.slice(segStart, start) });
    }
    current = part;
    segStart = start;
  });
  if (text.length > segStart) {
    segments.push({ part: current, start: segStart, text: text.slice(segStart) });
  }
  return segments;
}

/**
 * Measure a stored prompt: format, role, task id, and per-part characters and
 * estimated tokens (same estimator as `context_section_metrics`).
 *
 * @param text - Stored command text / 保存された指示文
 * @returns Measurement with parts in PROMPT_PART_KEYS order / 部品の並びを固定した計測結果
 */
export function measurePromptParts(text: string): PromptPartMeasurement {
  const byPart = new Map<PromptPartKey, PromptPartSize>();
  for (const seg of splitPromptIntoParts(text)) {
    const row = byPart.get(seg.part) ?? {
      part: seg.part,
      chars: 0,
      estimatedTokens: 0,
      occurrences: 0,
    };
    row.chars += seg.text.length;
    row.estimatedTokens += estimateTokens(seg.text);
    row.occurrences += 1;
    byPart.set(seg.part, row);
  }
  const parts = PROMPT_PART_KEYS.flatMap((k) => {
    const row = byPart.get(k);
    return row ? [row] : [];
  });
  return {
    format: detectPromptFormat(text),
    role: detectPromptRole(text),
    taskId: extractPromptTaskId(text),
    totalChars: text.length,
    totalEstimatedTokens: estimateTokens(text),
    parts,
  };
}
