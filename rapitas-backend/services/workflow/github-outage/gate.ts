/**
 * github-outage/gate
 *
 * The AutoMergeWatcher's outage gate (task 1731). At the head of each tick it reads the status
 * page and the symptoms of the previous tick's candidates and opens, continues or closes an
 * episode. While an episode applies, a candidate is not processed at all — so no CI-based
 * ci_repair, no budget spent, no give-up, no CI timeout and no merge (green or not). After
 * recovery each held PR is re-checked (recheck.ts) before going back to the normal verdict.
 * Not responsible for the verdict (classify.ts) or for persistence (state.ts).
 */
import { isMemoFresh } from '../auto-merge/candidate-memo';
import { createLogger } from '../../../config/logger';
import { logCycleEvent } from '../../observability';
import type { Candidate } from '../auto-merge-candidates';
import {
  classifyStatus,
  classifySymptom,
  combineVerdict,
  isSymptomatic,
  MAX_PROBES_PER_TICK,
  PROBE_INTERVAL_MS,
  RECOVERY_NONE_STREAK,
  STATUS_CACHE_MS,
  type PrProbe,
  type StatusVerdict,
} from './classify';
import { notifyLongOutageOnce, retryRecoveryNotices } from './notices';
import { advanceRecheck, beginRecheck, nudgeIfDue } from './recheck';
import { defaultGithubOutageDeps, type GithubOutageDeps } from './sources';
import {
  getOutageState,
  prKey,
  repoOfTask,
  saveOutageState,
  type CandidateRef,
  type OutageState,
  type PrMemory,
} from './state';

const log = createLogger('workflow:github-outage-gate');

let injected: GithubOutageDeps | null = null;
let statusCache: { at: number; verdict: StatusVerdict } | null = null;
const deps = (): GithubOutageDeps => injected ?? defaultGithubOutageDeps();

/** The side effects in force (injected under test). */
export const outageDeps = deps;

/**
 * Test-only: replace the side effects (status page, gh, clock). null restores the defaults.
 *
 * @param d - Partial deps merged over the inert defaults / 差し替える依存
 */
export function _setGithubOutageDepsForTests(d: Partial<GithubOutageDeps> | null): void {
  injected = d ? { ...defaultGithubOutageDeps(), ...d } : null;
  statusCache = null;
}

async function readStatus(now: number): Promise<StatusVerdict> {
  if (statusCache && now - statusCache.at < STATUS_CACHE_MS) return statusCache.verdict;
  const summary = await deps()
    .fetchStatus()
    .catch(() => null);
  statusCache = { at: now, verdict: classifyStatus(summary) };
  return statusCache.verdict;
}

function memoryOf(s: OutageState, ref: CandidateRef, now: number): PrMemory {
  const key = prKey(ref.taskId, ref.prNumber);
  // prettier-ignore
  s.prs[key] ??= {
    taskId: ref.taskId, prNumber: ref.prNumber, cwd: ref.cwd, repo: null, baseRef: null, headSha: null,
    headFirstSeenAt: now, hasRunHistory: false, lastProbeAt: 0, symptom: { kind: 'none' }, nudges: 0, lastNudgeAt: 0,
  };
  return s.prs[key];
}

const historyOf = (s: OutageState, m: PrMemory | undefined): boolean =>
  !!m && (m.hasRunHistory || s.baseHistory.includes(`${m.repo}|${m.baseRef}`));

async function probe(s: OutageState, mem: PrMemory, now: number): Promise<PrProbe | null> {
  const p = await deps()
    .probePr(mem.cwd, mem.prNumber)
    .catch(() => null);
  mem.lastProbeAt = now;
  if (!p) {
    mem.symptom = { kind: 'unknown' };
    return null;
  }
  if (p.headSha !== mem.headSha) {
    // head の観測時計だけを更新する。起こし直しの予算は PR・期間単位。
    Object.assign(mem, { headSha: p.headSha, headFirstSeenAt: now });
    delete mem.pendingRerun;
  }
  mem.repo = p.repo;
  mem.baseRef = p.baseRef;
  if ((p.anyRunCount ?? 0) > 0) {
    mem.hasRunHistory = true;
    const pair = `${p.repo}|${p.baseRef}`;
    if (!s.baseHistory.includes(pair)) s.baseHistory.push(pair);
  }
  mem.symptom = classifySymptom(p, now, {
    headFirstSeenAt: mem.headFirstSeenAt,
    hasRunHistory: historyOf(s, mem),
    excluded: mem.excluded,
  });
  // 起こし直した head に実行がない間は、20分の時計の更新だけで復旧とみなさない。
  if (s.episode && mem.nudges > 0 && p.anyRunCount === 0 && mem.symptom.kind === 'none') {
    mem.symptom = { kind: 'no_runs' };
  }
  return p;
}

/**
 * Observe GitHub once per tick, BEFORE candidate discovery (whose 12-block give-up must already
 * see the episode). Never throws.
 */
export async function observeGithubOutage(): Promise<void> {
  try {
    const s = getOutageState();
    const now = deps().now();
    const status = await readStatus(now);
    if (status.kind === 'ok') {
      const due = s.lastCandidates
        .map((r) => memoryOf(s, r, now))
        .filter((m) => now - m.lastProbeAt >= PROBE_INTERVAL_MS)
        // NOTE: routine probe only — an episode (suspicion or outage) or a PR without a fresh
        // watcher memo keeps the old cadence. The watcher already read this PR within RECHECK_MS.
        .filter((m) => s.episode || !isMemoFresh(m.taskId, m.prNumber, Date.now()))
        .slice(0, MAX_PROBES_PER_TICK);
      for (const m of due) {
        const p = await probe(s, m, now);
        if (p) await nudgeIfDue(m, p, now, deps());
      }
    }
    const current = s.lastCandidates
      .map((r) => s.prs[prKey(r.taskId, r.prNumber)])
      .filter((m): m is PrMemory => !!m);
    const verdict = combineVerdict(
      status,
      current.map((m) => m.symptom),
    );
    const repos = current
      .filter((m) => isSymptomatic(m.symptom) && m.repo)
      .map((m) => m.repo as string);

    if (verdict.kind !== 'none') {
      // 除外は同じ疑いの期間だけ有効。新しい期間や実障害には持ち越さない。
      if (verdict.kind === 'outage' || !s.episode) {
        for (const m of Object.values(s.prs)) delete m.excluded;
      }
      if (!s.episode) {
        s.episode = { id: `gh-${now}`, kind: verdict.kind, startedAt: now, reasons: verdict.reasons, noneStreak: 0, suspectedRepos: repos }; // prettier-ignore
        logCycleEvent('github.outage_started', {
          episodeId: s.episode.id,
          kind: verdict.kind,
          reasons: verdict.reasons,
        });
        log.warn({ verdict }, '[github-outage] GitHub outage detected — CI-based bounces wait');
      } else {
        Object.assign(s.episode, {
          kind: verdict.kind,
          reasons: verdict.reasons,
          noneStreak: 0,
          suspectedRepos: repos,
        });
      }
    } else if (s.episode) {
      s.episode.noneStreak += 1;
      if (s.episode.noneStreak >= RECOVERY_NONE_STREAK) beginRecheck(s, now);
    }
    if (s.episode) {
      const capped = Object.values(s.prs).filter((m) => m.excluded);
      await notifyLongOutageOnce(s.episode, Object.values(s.waiting), capped, now);
    }
    saveOutageState();
    await retryRecoveryNotices();
  } catch (err) {
    log.warn({ err }, '[github-outage] Observation failed — behaving as before this tick');
  }
}

/**
 * Remember this tick's candidates (probed at the head of the next tick) and forget the waiting
 * entries of tasks that left the candidate set (merged, closed, stopped).
 *
 * @param candidates - This tick's candidates / 今回の候補
 */
export function rememberGithubOutageCandidates(candidates: Candidate[]): void {
  const s = getOutageState();
  s.lastCandidates = candidates.map((c) => ({
    taskId: c.taskId,
    prNumber: c.prNumber,
    cwd: c.cwd,
  }));
  const live = new Set(candidates.map((c) => String(c.taskId)));
  for (const key of Object.keys(s.waiting)) if (!live.has(key)) delete s.waiting[key];
  const livePrs = new Set(candidates.map((c) => prKey(c.taskId, c.prNumber)));
  for (const key of Object.keys(s.prs)) if (!livePrs.has(key)) delete s.prs[key];
  saveOutageState();
}

/**
 * Whether the gate keeps this candidate out of `process` this tick. Held while an episode applies
 * (outage, or a suspicion on its repository); after recovery, held until its re-check is done —
 * then `waitSince` restarts so the CI timeout counts from now, not from before the outage.
 *
 * @param c - Candidate (its waitSince may be updated) / 候補
 * @returns True to skip `process` / process を呼ばないなら true
 */
export async function outageHoldsCandidate(c: Candidate): Promise<boolean> {
  try {
    return await decideHold(c);
  } catch (err) {
    // Fail closed only while an outage is known: then a gate error must not let process() bounce.
    const s = getOutageState();
    log.warn({ err, taskId: c.taskId }, '[github-outage] Hold decision failed');
    return !!s.episode || !!s.waiting[String(c.taskId)];
  }
}

async function decideHold(c: Candidate): Promise<boolean> {
  const s = getOutageState();
  const now = deps().now();
  const key = String(c.taskId);
  const mem = s.prs[prKey(c.taskId, c.prNumber)];
  if (mem?.waitSince != null)
    c.waitSince = new Date(Math.max(c.waitSince?.getTime() ?? 0, mem.waitSince));
  if (mem?.excluded && s.episode?.kind !== 'outage') {
    delete s.waiting[key]; // re-kick cap reached: this PR is judged as usual
    return false;
  }
  const entry = s.waiting[key];
  if (entry && !s.episode) {
    entry.phase = 'rechecking';
    entry.recoveredAt ??= now;
    const res = await advanceRecheck(entry, deps(), historyOf(s, mem));
    if (res === 'waiting') return true;
    delete s.waiting[key];
    memoryOf(s, c, now).waitSince = now;
    saveOutageState();
    c.waitSince = new Date(now);
    logCycleEvent('github.outage_rechecked', {
      task: c.taskId,
      prNumber: c.prNumber,
      action: 'done',
    });
    return false;
  }
  const ep = s.episode;
  if (!ep) return false;
  let applies: boolean = ep.kind === 'outage' || !!entry;
  if (!applies) {
    let repo = repoOfTask(c.taskId);
    if (!repo) {
      const mem = memoryOf(s, c, now);
      repo = (await probe(s, mem, now))?.repo ?? null;
    }
    applies = !!repo && ep.suspectedRepos.includes(repo);
  }
  if (!applies) return false;
  if (entry && entry.episodeId !== ep.id) {
    delete s.waiting[key]; // 再発した期間で保留し直し、古い確かめ直しの完了を通さない。
  }
  // prettier-ignore
  s.waiting[key] ??= {
    taskId: c.taskId, prNumber: c.prNumber, cwd: c.cwd, repo: repoOfTask(c.taskId), phase: 'held',
    heldAt: now, episodeId: ep.id, kind: ep.kind, episodeStartedAt: ep.startedAt,
  };
  s.waiting[key]!.phase = 'held';
  const tag = `${c.taskId}:${ep.id}`;
  if (!s.heldLogged.includes(tag)) {
    s.heldLogged.push(tag);
    logCycleEvent('github.outage_task_held', {
      task: c.taskId,
      prNumber: c.prNumber,
      cause: 'github_outage',
      episodeId: ep.id,
      kind: ep.kind,
      reasons: ep.reasons,
    });
  }
  saveOutageState();
  return true;
}
