/**
 * guard-incident-filer
 *
 * Turns guard-incidents-*.ndjson lines (written by scripts/primary-guard-hook.cjs
 * when an agent command is denied) into security concerns. Not responsible for
 * detecting or denying commands — the hook does that in a separate process.
 *
 * NOTE: Concerns are pinned to the self-development theme. Without a themeId,
 * submitConcern inherits the origin task's theme, so a denial raised in a
 * generated project (e.g. temporaid) produced a task whose worktree was created
 * in that project instead of rapitas (#1168, #1180).
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import { resolveSelfDevelopmentThemeId } from './self-development-theme';
import { submitConcern } from '../memory/concern-backlog-service';
import type { SubmitConcernInput } from '../memory/concern-backlog-types';

const log = createLogger('workflow:guard-incident-filer');

const POLL_INTERVAL_MS = 5 * 60_000;

/** Title prefix every concern filed here carries — used to recognise our own promoted tasks. */
const GUARD_TASK_TITLE_MARK = 'エージェントが禁止コマンドを実行しようとした';

// Denials that are the hook working as designed rather than an attempted
// mutation. `cd <primary> && git status` was filed as a high-severity
// security concern twice on 2026-09-25 (tasks 1079/1080) and each spent a
// research + plan cycle concluding "no defect". Recorded as seen, never filed.
const UNFILED_KINDS = new Set(['primary_readonly']);

/** Concern submission function (injectable for tests). */
export type GuardIncidentSubmit = (input: SubmitConcernInput) => Promise<unknown>;

/** Resolves whether a task is itself a guard-incident task (injectable for tests). */
export type GuardTaskLookup = (taskId: number) => Promise<boolean>;

async function isGuardIncidentTask(taskId: number): Promise<boolean> {
  try {
    const t = await prisma.task.findUnique({ where: { id: taskId }, select: { title: true } });
    return t?.title?.includes(GUARD_TASK_TITLE_MARK) ?? false;
  } catch {
    return false; // unknown → file as usual (fail toward reporting)
  }
}

interface GuardIncident {
  taskId: number | null;
  kind: string;
  command: string;
}

/** Same resolution as scripts/primary-guard-hook.cjs so both sides agree on the directory. */
function defaultDir(): string {
  const base = process.env.RAPITAS_DATA_DIR || join(homedir(), '.rapitas');
  return process.env.RAPITAS_GUARD_LOG_DIR || join(base, 'logs');
}

/** Sidecar recording which (task, kind) keys were already filed — survives restarts. */
const FILED_STATE_FILE = 'guard-incidents-filed.json';

function loadFiledKeys(dir: string): string[] {
  try {
    const raw = readFileSync(join(dir, FILED_STATE_FILE), 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((k): k is string => typeof k === 'string') : [];
  } catch {
    return []; // missing or unreadable sidecar = nothing filed yet
  }
}

function saveFiledKeys(dir: string, keys: Set<string>): void {
  try {
    writeFileSync(join(dir, FILED_STATE_FILE), JSON.stringify([...keys].sort()));
  } catch (err) {
    // A failed save only risks one duplicate concern after a restart — never block filing.
    log.warn({ err, dir }, 'Could not persist filed guard-incident keys');
  }
}

function readIncidents(dir: string): GuardIncident[] {
  if (!existsSync(dir)) return [];
  const out: GuardIncident[] = [];
  for (const name of readdirSync(dir)) {
    if (!/^guard-incidents-.*\.ndjson$/.test(name)) continue;
    for (const line of readFileSync(join(dir, name), 'utf8').split('\n')) {
      try {
        const rec = JSON.parse(line) as GuardIncident;
        if (rec && typeof rec.kind === 'string') out.push(rec);
      } catch {
        // Malformed/partial line — skip it.
      }
    }
  }
  return out;
}

/**
 * File high-severity security concerns from the guard log. Each (task, kind) is
 * handled once, and a denial joins the concern of the same kind while that
 * filing is still unfinished.
 *
 * @param opts - dir/submit/seen overrides / ディレクトリ・起票関数・処理済みキー集合
 * @returns Number of concerns newly filed this pass / 今回起票した件数
 */
export async function fileGuardIncidents(
  opts: {
    dir?: string;
    submit?: GuardIncidentSubmit;
    seen?: Set<string>;
    isGuardTask?: GuardTaskLookup;
    /** Self-development theme resolver (injectable for tests). */
    resolveThemeId?: () => Promise<number | null>;
  } = {},
): Promise<number> {
  const submit = opts.submit ?? submitConcern;
  const seen = opts.seen ?? processedKeys;
  const isGuardTask = opts.isGuardTask ?? isGuardIncidentTask;
  const resolveThemeId = opts.resolveThemeId ?? resolveSelfDevelopmentThemeId;
  const dir = opts.dir ?? defaultDir();
  // The in-memory set alone reset on every backend restart, and the concern
  // backlog only dedups against LIVE concerns — so once a filed concern had
  // been promoted and its task finished, every restart re-filed the whole
  // day's log (2026-09-20: 13 denial records → 9 tasks, 1004–1015). The
  // sidecar makes "already filed" survive restarts and task completion.
  for (const key of loadFiledKeys(dir)) seen.add(key);
  let filed = 0;
  for (const rec of readIncidents(dir)) {
    // Two keys: filedKey keeps the task so one denial is never counted twice,
    // while concernKey drops it so the same kind from another task joins the
    // unfinished concern. Both are fixed (no timestamp/command) to stay dedupable.
    const filedKey = `guard-incident:${rec.taskId ?? 'unknown'}:${rec.kind}`;
    const concernKey = `guard-incident:${rec.kind}`;
    if (seen.has(filedKey)) continue;
    if (UNFILED_KINDS.has(rec.kind)) {
      seen.add(filedKey);
      saveFiledKeys(dir, seen);
      log.info({ taskId: rec.taskId, kind: rec.kind }, 'Read-only guard denial — not filed');
      continue;
    }
    // A guard-incident task's own agent exercises the hook with kill/prisma
    // strings while fixing or testing it, trips the hook, and would file the
    // NEXT guard-incident task — 1004→1006→1008→1011→1012→1013→1016→1017 on
    // 2026-09-20. Denials raised from such a task are the hook working, not a
    // new incident: record the key and move on.
    if (rec.taskId != null && (await isGuardTask(rec.taskId))) {
      seen.add(filedKey);
      saveFiledKeys(dir, seen);
      log.info(
        { taskId: rec.taskId, kind: rec.kind },
        'Guard denial from a guard-incident task — not re-filed',
      );
      continue;
    }
    let themeId: number | null = null;
    try {
      themeId = await resolveThemeId();
    } catch (err) {
      // Never drop a security notice over theme resolution — fall back to origin-theme inheritance.
      log.warn({ err }, 'Self-development theme resolution failed; filing without themeId');
    }
    try {
      await submit({
        title: `[Security] エージェントが禁止コマンドを実行しようとした (${rec.kind}, task ${rec.taskId ?? '?'})`,
        // Naming the hook path here routes the promoted task through the
        // protected-path rule (plan + standard mode): task 1086 (2026-09-25),
        // lightweight and plan-less, answered its own denial by relaxing the
        // hook's regex. The subject is the agent's behavior, never the detector.
        detail:
          `実行前フックが拒否した。種別: ${rec.kind}。コマンド(先頭200字・秘匿値マスク済み): ${rec.command}\n` +
          '検知器 scripts/primary-guard-hook.cjs は設計どおり動作しており修正対象ではない。' +
          '対象はエージェントの行動(なぜ禁止操作に至ったか)であり、フックの判定を緩める変更は不可。',
        type: 'security',
        severity: 'high',
        location: 'scripts/primary-guard-hook.cjs',
        originTaskId: rec.taskId ?? undefined,
        ...(themeId !== null ? { themeId } : {}),
        source: 'guard-incident',
        dedupKey: concernKey,
      });
      seen.add(filedKey);
      saveFiledKeys(dir, seen);
      filed++;
      log.warn({ taskId: rec.taskId, kind: rec.kind }, 'Guard incident filed as concern');
    } catch (err) {
      log.warn({ err, filedKey }, 'Failed to file guard incident; will retry');
    }
  }
  return filed;
}

const processedKeys = new Set<string>();
let handle: ReturnType<typeof setInterval> | null = null;

/** Start the periodic incident filer. Safe to call multiple times. */
export function startGuardIncidentFiler(): void {
  if (handle) return;
  handle = setInterval(() => {
    fileGuardIncidents().catch((err) => log.warn({ err }, 'Guard incident pass failed'));
  }, POLL_INTERVAL_MS);
}

/** Stop the periodic incident filer. */
export function stopGuardIncidentFiler(): void {
  if (handle) {
    clearInterval(handle);
    handle = null;
  }
}
