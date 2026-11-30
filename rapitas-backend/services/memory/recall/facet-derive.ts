/**
 * facet-derive
 *
 * Pure derivation of structural facets (theme / task / file / dir /
 * question kind / gate) from a knowledge row and its task context (task 1606).
 * NOT responsible for storage (facet-index.ts).
 */
import { posix } from 'path';
import { parseTagsAsStrings } from '../utils';

/** Facet kinds named in the task: file/dir, theme, question kind, gate, task. */
export type FacetType = 'theme' | 'task' | 'file' | 'dir' | 'question_kind' | 'gate';

/** One facet value. */
export interface Facet {
  type: FacetType;
  value: string;
}

/** KB columns the derivation reads. */
export interface FacetSourceRow {
  id: number;
  sourceType: string;
  sourceId: string | null;
  themeId: number | null;
  taskId: number | null;
  tags: string;
  sourceRef: string | null;
}

/** Per-task context resolved from plan / transitions. */
export interface TaskFacetContext {
  files: string[];
  questionKinds: string[];
  gates: string[];
}

/**
 * Map a WorkflowTransition cause to a gate facet value.
 *
 * @param cause - Transition cause code. / 遷移の理由コード
 * @returns Gate name or null. / ゲート名
 */
export function gateOfCause(cause: string): string | null {
  if (cause === 'verify_repair') return 'verify';
  if (cause.startsWith('diff_review')) return 'diff_review';
  if (cause.startsWith('ci_repair')) return 'ci';
  if (cause.startsWith('presave')) return 'presave';
  return null;
}

/**
 * Normalize a path or glob into file / dir facets (dirs: up to 2 parents).
 *
 * @param raw - File path or glob pattern. / パスまたは glob
 * @returns Facets for it. / ファセット
 */
export function pathFacets(raw: string): Facet[] {
  let p = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!p || /^[a-z]+:\/\//i.test(p)) return [];
  const isGlob = /[*?]/.test(p) || p.endsWith('/');
  if (isGlob) p = p.replace(/\/?[^/]*[*?].*$/, '').replace(/\/$/, '');
  p = p.replace(/:\d+(-\d+)?$/, ''); // drop `file.ts:42` line suffixes
  if (!p) return [];
  const out: Facet[] = [];
  if (!isGlob) out.push({ type: 'file', value: p });
  let dir = isGlob ? p : posix.dirname(p);
  for (let i = 0; i < 2 && dir && dir !== '.' && dir !== '/'; i++) {
    out.push({ type: 'dir', value: dir });
    dir = posix.dirname(dir);
  }
  return out;
}

const looksLikePath = (s: string) => /^[\w.@-]+(\/[\w.@*-]+)+(:\d+(-\d+)?)?$/.test(s.trim());

/**
 * Task the row was learned from. A concern's `sourceId` names the task it was
 * FILED as, not its origin, so it is never used.
 *
 * @param row - KB row. / 知識の行
 * @returns Task id or null. / タスクID
 */
export function taskOfRow(row: FacetSourceRow): number | null {
  if (row.taskId != null) return row.taskId;
  if (row.sourceType === 'concern') return null;
  const m = /^task_(\d+)$/.exec(row.sourceId ?? '');
  return m ? Number(m[1]) : null;
}

/**
 * Derive facets for one KB row. Pure.
 *
 * @param row - KB row. / 知識の行
 * @param taskCtx - Context of its task, when known. / タスクの文脈
 * @returns De-duplicated facets. / ファセット
 */
export function deriveFacets(row: FacetSourceRow, taskCtx?: TaskFacetContext): Facet[] {
  const out: Facet[] = [];
  if (row.themeId != null) out.push({ type: 'theme', value: String(row.themeId) });
  const taskId = taskOfRow(row);
  if (taskId != null) out.push({ type: 'task', value: String(taskId) });
  for (const t of parseTagsAsStrings(row.tags)) {
    if (t.startsWith('loc:')) out.push(...pathFacets(t.slice(4)));
  }
  if (row.sourceRef && looksLikePath(row.sourceRef)) out.push(...pathFacets(row.sourceRef));
  if (taskCtx) {
    for (const f of taskCtx.files) out.push(...pathFacets(f));
    for (const k of taskCtx.questionKinds) out.push({ type: 'question_kind', value: k });
    for (const g of taskCtx.gates) out.push({ type: 'gate', value: g });
  }
  return dedupeFacets(out);
}

/**
 * Drop duplicate facets, keeping first-seen order.
 *
 * @param facets - Facets. / ファセット
 * @returns Unique facets. / 重複除去後
 */
export function dedupeFacets(facets: Facet[]): Facet[] {
  const seen = new Set<string>();
  return facets.filter((f) => {
    const k = `${f.type}\u0000${f.value}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}
