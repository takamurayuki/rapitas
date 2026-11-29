/**
 * kill-command-audit
 *
 * Writes every agent command that can kill a process (taskkill,
 * Stop-Process, kill, pkill, killall, .Kill()) to the kill audit in full,
 * with the target PIDs' name and birth where they can be resolved. Not
 * responsible for blocking the command: the backend only observes the CLI's
 * stream, and the CLI runs the command without waiting for us.
 *
 * Why: on 2026-11-27 explorer.exe was killed while two agents were running
 * tests, and the agents' commands were only logged truncated (500 / 160 /
 * 200 chars), so who killed it could not be established.
 *
 * Resolution order: (1) the last full snapshot a descendant tracker took, if
 * younger than 30 s; (2) a fresh snapshot right after, written as a second
 * line for what (1) could not resolve. What neither finds is `unresolved`
 * with a reason, so a missing record and a failed lookup stay distinguishable.
 */
import { createLogger } from '../../../config/logger';
import './child-process-binding';
import { getRecentSnapshot } from '../descendant-tracker';
import type { ProcessSnapshotEntry } from '../process-tree-kill';
import {
  ALWAYS_PROTECTED_NAMES,
  appendKillAudit,
  normExe,
  readTable,
} from '../../../../scripts/process-kill/verified-kill.cjs';
import type {
  KillAuditEntry,
  ProcessTable,
} from '../../../../scripts/process-kill/verified-kill.cjs';

const logger = createLogger('kill-command-audit');

/** How fresh the cached snapshot must be to resolve targets from it. */
export const CACHE_MAX_AGE_MS = 30_000;

const KILL_WORD = /\b(?:taskkill|stop-process|pkill|killall|tskill)\b|\bkill\b|\.kill\s*\(/i;

/**
 * Whether a command can kill a process. `skill`/`killer` are not matches.
 *
 * @param command - Full command text / コマンド全文
 * @returns True when it must be audited / 監査対象なら true
 */
export function detectKillCommand(command: string): boolean {
  return KILL_WORD.test(command);
}

/** PIDs and image names named by a kill command. */
export interface KillCommandTargets {
  pids: number[];
  names: string[];
}

/**
 * Extract the PIDs and image names a kill command names. Shell pipelines
 * (`Get-Process x | Stop-Process`) name no PID; they resolve by name or not at all.
 *
 * @param command - Full command text / コマンド全文
 * @returns Named targets / 指定された対象
 */
export function parseKillTargets(command: string): KillCommandTargets {
  const pids = new Set<number>();
  const names = new Set<string>();
  const add = (v: string) => {
    const n = Number(v);
    if (Number.isSafeInteger(n) && n > 0) pids.add(n);
  };
  for (const m of command.matchAll(/(?:^|\s)\/{1,2}pid[\s:]+(\d+)/gi)) add(m[1]);
  for (const m of command.matchAll(/-Id\s+((?:\d+\s*,\s*)*\d+)/gi))
    m[1].split(',').forEach((v) => add(v.trim()));
  for (const m of command.matchAll(/process\.kill\(\s*(\d+)/gi)) add(m[1]);
  for (const m of command.matchAll(/(?:^|[\s;&|(])kill((?:\s+-[\w-]+)*)((?:\s+%?\d+)+)/gi)) {
    for (const v of m[2].trim().split(/\s+/)) if (!v.startsWith('%')) add(v);
  }
  for (const m of command.matchAll(/(?:^|\s)\/{1,2}im\s+("[^"]+"|\S+)/gi))
    names.add(m[1].replace(/"/g, ''));
  for (const m of command.matchAll(/-Name\s+("[^"]+"|'[^']+'|[\w.,-]+)/gi))
    m[1]
      .replace(/["']/g, '')
      .split(',')
      .forEach((n) => names.add(n.trim()));
  for (const m of command.matchAll(/\b(?:pkill|killall)(?:\s+-\S+)*\s+("[^"]+"|\S+)/gi))
    names.add(m[1].replace(/"/g, ''));
  return { pids: [...pids], names: [...names].filter(Boolean) };
}

/** Context of the agent run that issued the command. */
export interface AgentCommandContext {
  agent: 'claude' | 'codex' | 'gemini';
  taskId?: number;
  executionId?: number;
}

/** Side effects, injectable for tests. */
export interface KillCommandAuditDeps {
  cachedSnapshot: () => ProcessSnapshotEntry[] | null;
  freshTable: () => Promise<ProcessTable>;
  audit: (entry: KillAuditEntry) => unknown;
  now: () => number;
}

const liveDeps: KillCommandAuditDeps = {
  cachedSnapshot: () => getRecentSnapshot(CACHE_MAX_AGE_MS)?.entries ?? null,
  freshTable: () => readTable({ timeoutMs: 15_000 }),
  audit: (entry) => {
    if (!appendKillAudit(entry)) throw new Error('停止コマンドの監査ログに追記できません');
  },
  now: Date.now,
};

type AuditTarget = KillAuditEntry['targets'][number];

/**
 * An agent command aimed at a protected process is recorded as `refused`
 * (rapitas never kills it; the record flags the attempt): the backend itself
 * or a system process the 2026-11-27 incident took down.
 */
function observed(spec: string, r: { pid: number; birth?: string; exe?: string }): AuditTarget {
  const base = { spec, pid: r.pid, name: r.exe ?? '', birth: r.birth ?? '' };
  if (r.pid === process.pid) return { ...base, result: 'refused', why: 'protected-backend' };
  if (ALWAYS_PROTECTED_NAMES.has(normExe(r.exe ?? '')))
    return { ...base, result: 'refused', why: 'protected-name' };
  return { ...base, result: 'observed' };
}

function resolve(
  parsed: KillCommandTargets,
  rows: Array<{ pid: number; birth?: string; exe?: string }> | null,
  spec: string,
): { found: AuditTarget[]; missingPids: number[]; missingNames: string[] } {
  const found: AuditTarget[] = [];
  const missingPids: number[] = [];
  const missingNames: string[] = [];
  const byPid = new Map((rows ?? []).map((r) => [r.pid, r]));
  for (const pid of parsed.pids) {
    const r = byPid.get(pid);
    if (r) found.push(observed(spec, r));
    else missingPids.push(pid);
  }
  for (const name of parsed.names) {
    const matches = (rows ?? []).filter((r) => normExe(r.exe ?? '') === normExe(name));
    for (const r of matches) found.push(observed(`${spec}-name:${name}`, r));
    if (matches.length === 0) missingNames.push(name);
  }
  return { found, missingPids, missingNames };
}

function entry(
  command: string,
  ctx: AgentCommandContext,
  targets: AuditTarget[],
  now: number,
  reason: string,
): KillAuditEntry {
  return {
    ts: new Date(now).toISOString(),
    kind: 'agent-command',
    source: `agent:${ctx.agent}`,
    reason,
    command,
    targets,
    host: { pid: process.pid, role: 'backend' },
  };
}

/**
 * Audit one agent command if it can kill a process. Returns after the first
 * line is written; the fresh-snapshot line follows asynchronously.
 *
 * @param command - Full, untruncated command / 切り詰めていないコマンド全文
 * @param ctx - Which agent run issued it / 発行したエージェント
 * @param deps - Side effects / 副作用
 * @returns The follow-up promise (tests await it), or null when not a kill command / 追記の完了
 */
export function auditAgentCommand(
  command: string,
  ctx: AgentCommandContext,
  deps: KillCommandAuditDeps = liveDeps,
): Promise<void> | null {
  if (typeof command !== 'string' || !detectKillCommand(command)) return null;
  return writeKillCommandAudit(command, ctx, deps).catch((err: unknown) => {
    logger.warn({ err, agent: ctx.agent, taskId: ctx.taskId }, '[kill-command-audit] audit failed');
  });
}

async function writeKillCommandAudit(
  command: string,
  ctx: AgentCommandContext,
  deps: KillCommandAuditDeps,
): Promise<void> {
  const parsed = parseKillTargets(command);
  const where = [
    ctx.taskId != null ? `task ${ctx.taskId}` : '',
    ctx.executionId != null ? `execution ${ctx.executionId}` : '',
  ]
    .filter(Boolean)
    .join(', ');
  let cached: ProcessSnapshotEntry[] | null = null;
  let unresolvedWhy: string;
  try {
    cached = deps.cachedSnapshot();
    unresolvedWhy = cached ? 'not-in-cache' : 'no-recent-snapshot';
  } catch {
    unresolvedWhy = 'cache-unavailable';
  }
  const first = resolve(parsed, cached, 'cache');
  const targets: AuditTarget[] = [...first.found];
  for (const pid of first.missingPids)
    targets.push({ spec: 'pid', pid, result: 'unresolved', why: unresolvedWhy });
  for (const name of first.missingNames)
    targets.push({ spec: `name:${name}`, result: 'unresolved', why: unresolvedWhy });
  if (/\|(?!\|)[ \t]*(?:Stop-Process\b|xargs\b[^\r\n|;]*\bkill\b)/i.test(command))
    targets.push({ spec: 'command', result: 'unresolved', why: 'piped' });
  else if (parsed.pids.length === 0 && parsed.names.length === 0)
    targets.push({ spec: 'command', result: 'unresolved', why: 'no-pid-in-command' });
  deps.audit(entry(command, ctx, targets, deps.now(), where));
  logger.info(
    { agent: ctx.agent, taskId: ctx.taskId, pids: parsed.pids, names: parsed.names },
    '[kill-command-audit] agent ran a kill command (full text in the kill audit)',
  );
  if (first.missingPids.length === 0 && first.missingNames.length === 0) return;
  const rest: KillCommandTargets = { pids: first.missingPids, names: first.missingNames };
  const followUp = `${where} (follow-up)`.trim();
  let table: ProcessTable;
  try {
    table = await deps.freshTable();
  } catch (err) {
    deps.audit(
      entry(
        command,
        ctx,
        [{ spec: 'lookup', result: 'unresolved', why: `table-unavailable: ${String(err)}` }],
        deps.now(),
        followUp,
      ),
    );
    return;
  }
  const late = resolve(rest, table.rows, 'after');
  const lateTargets: AuditTarget[] = [
    ...late.found,
    ...late.missingPids.map((pid) => ({
      spec: 'pid',
      pid,
      result: 'unresolved' as const,
      why: 'gone',
    })),
    ...late.missingNames.map((name) => ({
      spec: `name:${name}`,
      result: 'unresolved' as const,
      why: 'gone',
    })),
  ];
  deps.audit(entry(command, ctx, lateTargets, deps.now(), followUp));
}

/**
 * Audit a tool call's input when it carries a shell command (Claude `Bash`,
 * Gemini `run_shell_command`, PowerShell tools). Never throws.
 *
 * @param ctx - Which agent run issued it / 発行したエージェント
 * @param toolName - Tool name / ツール名
 * @param input - Tool input / ツール入力
 */
export function auditToolInput(ctx: AgentCommandContext, toolName: string, input: unknown): void {
  try {
    if (!input || typeof input !== 'object') return;
    const rec = input as Record<string, unknown>;
    const command = typeof rec.command === 'string' ? rec.command : rec.cmd;
    if (typeof command !== 'string') return;
    void auditAgentCommand(command, ctx)?.catch(() => {});
  } catch (err) {
    logger.warn({ err, toolName }, '[kill-command-audit] audit failed');
  }
}
