/**
 * concern-backlog-submit
 *
 * Filing path of the concern backlog: mojibake repair, dedup/recurrence policy,
 * anti-monoculture gates, relevance pre-check and the final KnowledgeEntry insert.
 * Does not read lists or mutate existing concerns. Public API is re-exported by
 * concern-backlog-service.ts.
 */
import { createHash } from 'crypto';
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import { sanitizeMarkdownContent } from '../../utils/common/mojibake-detector';
import { findSaturatedTheme, findNearDuplicate, CONCERN_NEARDUP_JACCARD } from './theme-saturation';
import { resolveTaskThemeId, resolveDefaultThemeId } from './theme-resolution';
import { resolveFiling } from './concern-recurrence-policy';
import { dedupContentHash } from './concern-dedup-hash';
import { checkConcernStillRelevant } from './concern-relevance-check';
import { captureCitationTag } from './concern-review-snapshot';
import { isDiscardedTaskCoolingOff } from './concern-discard-cooloff';
import {
  normalizeConcernType,
  normalizeConcernSeverity,
  SEVERITY_WEIGHT,
  type SubmitConcernInput,
  type ConcernFilingResult,
} from './concern-backlog-types';

// Theme-saturation additionally requires this whole-title bigram similarity so
// a single short shared token (e.g. "Codex") can no longer anchor an
// unrelated concern into the wrong theme (#888, concern #7336).
const CONCERN_SATURATION_MIN_JACCARD = (() => {
  const v = parseFloat(process.env.RAPITAS_CONCERN_SATURATION_MIN_JACCARD ?? '0.2');
  return Number.isFinite(v) && v >= 0 && v <= 1 ? v : 0.2;
})();

const log = createLogger('memory:concern-backlog');

function contentHash(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

/**
 * Task statuses meaning a concern's follow-up work has closed out. Kept in sync
 * with completed-task-cleanup's TERMINAL_SUBTASK_STATUSES.
 */
const TERMINAL_TASK_STATUSES = ['done', 'completed', 'failed', 'cancelled', 'archived'];

/**
 * Finds a LIVE concern that should dedup-block a new filing with this hash, or
 * null when none does. "Live" = still actionable: an `open` concern, a
 * `task_created` concern whose follow-up task hasn't reached a terminal state,
 * or one whose task was discarded (cancelled or deleted) within the cool-off.
 *
 * Resolved, dismissed-elsewhere by forgetting (non-active), and `task_created`
 * rows whose task already finished do NOT block: the same signature recurring
 * after its follow-up closed out is a genuine regression — e.g. a mainline
 * workflow ci_watch filed, that got fixed, then broke again — and must file a
 * fresh concern instead of being silently swallowed by the closed-out row's
 * hash. A `dismissed` row still blocks (respects the user's explicit dismiss).
 * Security concerns get no cool-off.
 *
 * @param hash - contentHash of the concern being filed / 起票する懸念のハッシュ
 * @param type - Type of the concern being filed / 起票する懸念の種別
 * @returns Blocking concern id, or null when a fresh filing is allowed / ブロックするID、無ければnull
 */
async function findBlockingDuplicate(hash: string, type: string): Promise<number | null> {
  // `resolved` and forgotten (forgettingStage != 'active') rows are excluded in
  // the query: they represent a closed-out problem, so a recurrence is new.
  const rows = await prisma.knowledgeEntry.findMany({
    where: {
      contentHash: hash,
      sourceType: 'concern',
      forgettingStage: 'active',
      sourceId: { not: 'resolved' },
    },
    select: { id: true, sourceId: true, category: true },
  });
  for (const row of rows) {
    const sourceId = row.sourceId ?? 'open';
    const taskMatch = sourceId.match(/^task_(\d+)$/);
    if (!taskMatch) return row.id; // 'open' or 'dismissed' → still live/blocking
    // task_created: block while the follow-up task is in flight. A finished one
    // means the fix landed, so a recurrence re-files; a discarded one does not.
    const taskId = Number(taskMatch[1]);
    const task = await prisma.task
      .findUnique({ where: { id: taskId }, select: { status: true, updatedAt: true } })
      .catch(() => null);
    if (task && !TERMINAL_TASK_STATUSES.includes(task.status)) return row.id;
    // Security notices are never cooled off, whichever side is marked security.
    if (row.category === 'security' || type === 'security') continue;
    if (await isDiscardedTaskCoolingOff(taskId, task)) return row.id;
  }
  return null;
}

/**
 * Files a concern into the backlog. Deduplicates by `dedupKey` when provided,
 * otherwise by title+detail. The returned `outcome`/`reason` let a caller
 * tell a genuine new filing apart from a merge into an existing row or a
 * silent anti-monoculture suppression (#888) — `id` alone cannot.
 *
 * @param input - Concern details / 懸念の詳細
 * @returns The anchoring/created KnowledgeEntry id plus how it got there / ID と起票結果の内訳
 */
export async function submitConcern(input: SubmitConcernInput): Promise<ConcernFilingResult> {
  // 文字化けチェック＆修正: repair title/detail BEFORE storing so a garbled concern
  // never lands in the backlog (agent submissions over curl/files on Windows can
  // arrive mojibake'd). Only an effective fix is adopted; clean text is untouched.
  const sanTitle = sanitizeMarkdownContent(input.title);
  const sanDetail = sanitizeMarkdownContent(input.detail);
  input = { ...input, title: sanTitle.content, detail: sanDetail.content };
  if (sanTitle.wasFixed || sanDetail.wasFixed) {
    log.info(
      { issues: [...sanTitle.issues, ...sanDetail.issues] },
      '[concern-backlog] Repaired mojibake before registering concern',
    );
  }
  const type = normalizeConcernType(input.type);
  const severity = normalizeConcernSeverity(input.severity);
  // A stable dedupKey wins over title+detail so a recurring concern whose detail
  // carries volatile parts (stack traces, counts) is still filed only once.
  const hash = input.dedupKey
    ? dedupContentHash(input.dedupKey)
    : contentHash(`concern:${input.title}:${input.detail}`);

  const decision = await resolveFiling(prisma, {
    input,
    hash,
    severity,
    findBlockingDuplicate: (h) => findBlockingDuplicate(h, type),
  });
  if (decision.reuseId != null) {
    const reason = decision.reuseReason ?? 'dedup-live-duplicate';
    return { id: decision.reuseId, outcome: 'reused', reason, stored: false };
  }

  // Anti-monoculture: concerns are the bigger flood source — the agent re-files
  // near-identical "gen:type-guards / SSOT / Prettier-drift" concerns as it works
  // the same theme, and they promote to tasks FIRST. Reject a title that shares a
  // ≥8-char substring with ≥3 existing OPEN concerns (a near-dup re-file or an
  // over-covered theme). Skipped for dedupKey'd concerns (those have their own
  // stable identity, e.g. test-baseline:<file>). Returns the anchor id as a no-op.
  if (!input.dedupKey) {
    const dupId = await findNearDuplicate(
      input.title,
      { sourceType: 'concern', openConcernOnly: true, newDetail: input.detail },
      CONCERN_NEARDUP_JACCARD,
    );
    if (dupId != null) {
      log.info(
        { dupId, title: input.title, threshold: CONCERN_NEARDUP_JACCARD },
        '[concern-backlog] Rejected concern: near-duplicate of an existing concern (anti-monoculture)',
      );
      return { id: dupId, outcome: 'suppressed', reason: 'near-duplicate', stored: false };
    }

    const anchorId = await findSaturatedTheme(input.title, {
      sourceType: 'concern',
      cap: 3,
      // 8 chars was too high for Japanese: theme markers like "境界値テスト"(6),
      // "差分スキャン"(6), "マニフェスト"(6), "型ガード生成"(6) share only 4-6 chars,
      // so a "境界値テスト自動生成/drift検知" monoculture slipped straight through
      // (lcsLen maxed at 6 across the cluster). 5 catches those 5-6 char clusters
      // while staying above the 3-char generic words (テスト/自動/生成/CI) that must
      // NOT trip the gate. Env-tunable. (Idea gate uses SALIENT_LEN=4 / cap=8.)
      salient: Number(process.env.RAPITAS_CONCERN_SATURATION_SALIENT) || 5,
      openConcernOnly: true,
      minJaccard: CONCERN_SATURATION_MIN_JACCARD,
      newDetail: input.detail,
    });
    if (anchorId != null) {
      log.info(
        { anchorId, title: input.title },
        '[concern-backlog] Rejected concern: theme over-represented / near-duplicate (anti-monoculture)',
      );
      return { id: anchorId, outcome: 'suppressed', reason: 'theme-saturation', stored: false };
    }

    // Filing-time relevance pre-check (Jev — see concern-relevance-check.ts).
    // The existing staleness checks (log-concern-recurrence.ts,
    // self-detect-relevance.ts) only run later, at promotion time, and only
    // for log-derived / 2 of the known self-detect signature shapes. This
    // runs here for every text-deduped concern instead, judged by Jev's
    // natural-language reasoning rather than per-signature code. No-ops
    // entirely (checkConcernStillRelevant returns null immediately) until
    // RAPITAS_JEV_API_KEY is configured — filing proceeds unchanged.
    const relevance = await checkConcernStillRelevant({
      title: input.title,
      detail: input.detail,
    }).catch((err) => {
      log.warn({ err }, '[concern-backlog] Jev relevance check threw — filing as usual');
      return null;
    });
    if (relevance?.relevant === false) {
      log.info(
        { title: input.title, confidence: relevance.confidence },
        '[concern-backlog] Rejected concern: Jev judged it no longer relevant',
      );
      return { id: null, outcome: 'suppressed', reason: 'jev-not-relevant', stored: false };
    }
  }

  // 'agent' fallback mirrors hypothesis-service's `input.source ?? 'agent'`; every
  // current caller passes source explicitly, so this only guards future direct calls.
  const tags = [`severity:${decision.severity ?? severity}`, `source:${input.source ?? 'agent'}`];
  if (input.location?.trim()) tags.push(`loc:${input.location.trim()}`);
  if (decision.extraTag) tags.push(decision.extraTag);

  // Always attribute a concern to a real theme, mirroring submitIdea's same
  // invariant (idea-box-service.ts): use the caller's themeId, else the
  // origin task's theme, else the default theme. Without this, any caller
  // that omitted themeId (whether or not it passed originTaskId) left the
  // concern permanently theme-less — invisible in theme-filtered UI, AND
  // invisible to per-theme backlog auto-promotion (listConcerns' `where.
  // themeId = themeId` never matches a null row), silently stalling forever.
  let themeId = input.themeId ?? null;
  if (themeId == null) {
    if (input.originTaskId != null) themeId = await resolveTaskThemeId(input.originTaskId);
    if (themeId == null) themeId = await resolveDefaultThemeId();
  }

  // The promoter compares these lines with the origin task's merged head (task 2215).
  if (input.source === 'adversarial_review_out_of_criteria' && input.originTaskId != null) {
    const cite = await captureCitationTag(input.originTaskId, input.location);
    if (cite) tags.push(cite);
  }

  const entry = await prisma.knowledgeEntry.create({
    data: {
      sourceType: 'concern',
      // sourceId encodes the lifecycle status ('open' | 'task_<id>' | 'dismissed').
      sourceId: 'open',
      title: input.title,
      content: decision.detail ?? input.detail,
      contentHash: hash,
      // category holds the type so getConcernStats can group by it.
      category: type,
      tags: JSON.stringify(tags),
      confidence: SEVERITY_WEIGHT[decision.severity ?? severity],
      themeId,
      taskId: input.originTaskId ?? null,
      forgettingStage: 'active',
      decayScore: 1.0,
      validationStatus: 'pending',
    },
  });

  log.info(
    {
      id: entry.id,
      type,
      severity: decision.severity ?? severity,
      themeId,
      originTaskId: input.originTaskId,
      source: input.source,
    },
    'Concern filed',
  );
  return {
    id: entry.id,
    outcome: 'created',
    reason: decision.detail != null ? 'recurrence-of-done' : 'new',
    stored: true,
  };
}
