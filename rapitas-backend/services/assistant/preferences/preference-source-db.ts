/**
 * preference-source-db
 *
 * The database side of the preference scan: reads chat messages, draft outcomes
 * and answer records, and keeps the scan's own marks as `preference.scan` audit
 * rows (no schema change). Not responsible for judging or storing candidates.
 */
import { prisma } from '../../../config/database';
import { collectAnswerRecords } from '../../supervision/answer-records/answer-record-collect';
import { recordAction } from '../action-log';
import {
  LOOKBACK_DAYS,
  type OutcomeRow,
  type PreferenceSources,
  type RawInputs,
  type ScanState,
} from './preference-sources';

const DAY_MS = 86_400_000;
// Marks outlive the lookback by a day so a material at its edge is not judged twice.
const MARK_DAYS = LOOKBACK_DAYS + 1;
/** Messages read per pass; older ones fall out of the window anyway. */
const MAX_MESSAGES = 2000;

type Json = Record<string, unknown>;
const parse = (text: string | null | undefined): Json | null => {
  if (!text) return null;
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' ? (value as Json) : null;
  } catch {
    return null;
  }
};
const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];

async function readState(now: Date): Promise<ScanState> {
  const rows = await prisma.assistantAction.findMany({
    where: {
      capabilityId: 'preference.scan',
      createdAt: { gte: new Date(now.getTime() - MARK_DAYS * DAY_MS) },
    },
    select: { resultJson: true },
  });
  const state: ScanState = { processed: new Set(), failures: new Map() };
  for (const row of rows) {
    const result = parse(row.resultJson);
    strings(result?.processed).forEach((k) => state.processed.add(k));
    for (const key of strings(result?.failed)) {
      state.failures.set(key, (state.failures.get(key) ?? 0) + 1);
    }
  }
  return state;
}

async function readOutcomes(since: Date): Promise<OutcomeRow[]> {
  const rows = await prisma.assistantAction.findMany({
    where: { capabilityId: 'proposal.outcome', createdAt: { gte: since } },
    orderBy: { id: 'asc' },
    select: { id: true, argumentsJson: true, resultJson: true },
  });
  const parsed = rows.flatMap((row) => {
    const result = parse(row.resultJson);
    const proposalId = parse(row.argumentsJson)?.proposalId;
    if (!result || typeof proposalId !== 'number') return [];
    return [{ row, result, proposalId }];
  });
  const wanted = [
    ...new Set(
      parsed.flatMap((p) => [
        p.proposalId,
        ...(typeof p.result.createdActionId === 'number' ? [p.result.createdActionId] : []),
      ]),
    ),
  ];
  const linked = await prisma.assistantAction.findMany({
    where: { id: { in: wanted } },
    select: { id: true, argumentsJson: true, resultJson: true },
  });
  const byId = new Map(linked.map((l) => [l.id, l]));
  return parsed.map(({ row, result, proposalId }) => {
    const created = byId.get(result.createdActionId as number);
    const args = parse(created?.argumentsJson);
    return {
      id: row.id,
      proposalId,
      outcome: String(result.outcome),
      changed: strings(result.changed),
      proposal: parse(byId.get(proposalId)?.resultJson)?.proposal ?? null,
      // A roadmap commit keeps the summarised steps; a task create keeps the task itself.
      sent: result.kind === 'roadmap' ? (args?.sentSteps ?? null) : args,
    };
  });
}

async function readRaw(now: Date): Promise<RawInputs> {
  const since = new Date(now.getTime() - LOOKBACK_DAYS * DAY_MS);
  const [messages, outcomes, records] = await Promise.all([
    prisma.rapiChatMessage.findMany({
      where: { createdAt: { gte: since }, role: { in: ['user', 'assistant'] } },
      // Newest first so the cap drops the oldest, then put back in order.
      orderBy: { id: 'desc' },
      take: MAX_MESSAGES,
      select: { id: true, spaceId: true, role: true, text: true },
    }),
    readOutcomes(since),
    collectAnswerRecords(prisma as never, now),
  ]);
  return { messages: messages.reverse(), outcomes, answers: records };
}

/** The production database side. */
export const databaseSources: PreferenceSources = {
  readState,
  readRaw,
  writeScan: (record) =>
    recordAction({ capabilityId: 'preference.scan', status: 'executed', result: record }),
};
