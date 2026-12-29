/**
 * RoadmapResolve
 *
 * Not believing the model.
 *
 * Everything here exists because the draft is invented: a theme id that is
 * not there, a step with no title, a question with one option, a day count
 * that is a float. Each is turned into something harmless — a proposal to
 * create, a dropped row, an absent date — rather than passed on as though
 * it were a fact. An invented id taken at face value files work into
 * nothing; a bad date is worse, because it looks like a decision.
 *
 * Nothing here calls a model or a database, which is what makes it the part
 * that can be tested exhaustively.
 *
 * Not responsible for asking — see `roadmap-draft.ts`.
 */
import { MAX_ROADMAP_STEPS, MAX_ROADMAP_QUESTIONS, type NamedRef } from './roadmap-prompts';
import type { DraftStep, Placement, RoadmapQuestion } from './roadmap-types';
import { matchRecommendation } from './roadmap-recommendation';
import {
  composeDescription,
  criteriaFromDescription,
  proposeCriteria,
  withoutCriteriaSection,
} from './criteria-proposal';

/** Keeps one chatty answer from filling the panel. */
export const MAX_TITLE = 120;
export const MAX_BODY = 1200;
export const MAX_OPTION = 80;

/** What the model returns, before any of it is believed. */
export interface RawDraft {
  goal?: unknown;
  themeChoice?: unknown;
  projectChoice?: unknown;
  questions?: unknown;
  steps?: unknown;
  milestones?: unknown;
  deadlineInDays?: unknown;
  assumptions?: unknown;
  comparisonAxes?: unknown;
  /** The exam and round, only for a certification goal. */
  examName?: unknown;
  /** Indexes of the assumptions that only say to check the schedule. */
  scheduleAssumptions?: unknown;
}

/** Most things one step may name as used or made, and their length. */
const MAX_ARTIFACTS = 3;
const MAX_ARTIFACT_NAME = 40;

/** Ten years out. Past this a day count is a misread, not a plan. */
const MAX_DAYS_OUT = 3650;

/**
 * A whole number of days from today, or undefined.
 *
 * Counts rather than dates is the whole point: the model is asked "how many
 * days", because asked for a date it produces one that is plausible and
 * wrong, and nothing downstream can tell the difference.
 */
export function asDayCount(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isInteger(value)) return undefined;
  if (value < 0 || value > MAX_DAYS_OUT) return undefined;
  return value;
}

/** That many days after today, as YYYY-MM-DD. */
export function dayAfter(today: Date, days: number): string {
  const when = new Date(today.getTime());
  when.setUTCDate(when.getUTCDate() + days);
  return when.toISOString().slice(0, 10);
}

// NOTE: Moved to criteria-text.ts so the routes can write the stored
// description without importing this module; re-exported for existing callers.
export { composeDescription };

/**
 * Pull the first JSON object out of a reply that may be fenced or chatty.
 *
 * Parameterised by the shape expected, defaulting to a draft so every
 * existing caller reads the same. The type is a claim about what was asked
 * for, never a guarantee about what came back — every field of every shape
 * this returns is `unknown` for exactly that reason.
 */
export function extractJson<T = RawDraft>(text: string): T | null {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidate = fenced ? fenced[1] : text;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1)) as T;
  } catch {
    return null;
  }
}

/** A non-empty trimmed string, or undefined. */
export function asText(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed.slice(0, max) : undefined;
}

/**
 * Resolve a proposed placement against what actually exists.
 *
 * An id the model invented is the dangerous case: taken at face value it
 * files the work into something that is not there. It becomes a proposal to
 * create instead, which the user can see and refuse.
 */
export function resolvePlacement(
  raw: unknown,
  known: NamedRef[],
  fallback: 'new' | 'none',
): Placement {
  const choice = (raw ?? {}) as { kind?: unknown; id?: unknown; name?: unknown; reason?: unknown };
  const reason = asText(choice.reason, MAX_BODY) ?? '';

  if (choice.kind === 'existing' && typeof choice.id === 'number') {
    const found = known.find((k) => k.id === choice.id);
    if (found) return { kind: 'existing', id: found.id, name: found.name };
    // Invented. Fall through to proposing something rather than pointing at
    // an id that is not there.
  }

  if (choice.kind === 'none') return { kind: 'none', reason };

  const name = asText(choice.name, MAX_TITLE);
  if (name) return { kind: 'new', name, reason };

  return fallback === 'none' ? { kind: 'none', reason } : { kind: 'new', name: '', reason };
}

/**
 * Keep the steps that could actually become a task.
 *
 * @param raw - Whatever the model put in `steps` / モデルの出力
 * @param dates - Today, and the deadline in days when one was named / 起点日と期限
 * @returns The steps worth showing / 表示に足るステップ
 */
export function resolveSteps(
  raw: unknown,
  dates: { today: Date; deadlineInDays?: number; isDevelopment?: boolean },
): DraftStep[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((s): DraftStep | null => {
      const step = (s ?? {}) as {
        title?: unknown;
        description?: unknown;
        action?: unknown;
        done?: unknown;
        dueInDays?: unknown;
        uses?: unknown;
        produces?: unknown;
        obtain?: unknown;
        subject?: unknown;
        exam?: unknown;
      };
      const title = asText(step.title, MAX_TITLE);
      if (!title) return null;

      const action = asText(step.action, MAX_BODY);
      const done = Array.isArray(step.done)
        ? step.done.map((d) => asText(d, MAX_OPTION)).filter((d): d is string => !!d)
        : [];
      // `description` is the older shape, still accepted: a model that
      // answers in it is not wrong, it is just less structured.
      // A step with fewer than three criteria is supplemented with checkable
      // ones built from its title (design 段B), written into the description
      // too, so the column and the text the user reads agree.
      const legacy = action ? undefined : (asText(step.description, MAX_BODY) ?? '');
      const listed = action ? done : criteriaFromDescription(legacy);
      const body = action ?? withoutCriteriaSection(legacy ?? '');
      const proposed = proposeCriteria({
        title,
        proposed: listed,
        description: body,
        // NOTE: Only passed when known; omitted means development rules, as before.
        ...(dates.isDevelopment !== undefined ? { isDevelopment: dates.isDevelopment } : {}),
      });
      // NOTE: Always re-composed from the final criteria set, never kept as
      // sent. Comparing the normalised list against the final set could not
      // see a duplicate the normaliser had already dropped, so `A／B／C／A`
      // stayed four lines in the text while the column held three (review
      // fix3 item 3; fix2 item 1 was the same rule for a list cut to seven).
      const description = composeDescription(body, proposed.criteria);

      const due = asDayCount(step.dueInDays);
      // Dates only mean something relative to a deadline. Without one the
      // numbers would be invented pressure.
      const dated =
        due !== undefined && dates.deadlineInDays !== undefined
          ? // A step due after the thing it is for has already happened is
            // not a plan: the step's date is what is wrong, not the deadline.
            dayAfter(dates.today, Math.min(due, dates.deadlineInDays))
          : undefined;
      const uses = artifactNames(step.uses);
      const produces = artifactNames(step.produces);
      const obtain = artifactNames(step.obtain);
      const subject = asText(step.subject, MAX_ARTIFACT_NAME);

      return {
        title,
        description,
        acceptanceCriteria: proposed.criteria,
        // Display only: who checks each one, vague hints, the score. Stripped
        // by the commit schema, so it never reaches a task.
        criteriaItems: proposed.items,
        criteriaQuality: proposed.quality,
        ...(dated ? { dueDate: dated } : {}),
        ...(uses.length > 0 ? { uses } : {}),
        ...(produces.length > 0 ? { produces } : {}),
        ...(obtain.length > 0 ? { obtain } : {}),
        ...(subject ? { subject } : {}),
        ...(step.exam === 'application' ? { examRole: 'application' as const } : {}),
      };
    })
    .filter((s): s is DraftStep => s !== null)
    .slice(0, MAX_ROADMAP_STEPS);
}

/** The named things a step uses or makes. */
function artifactNames(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((name) => asText(name, MAX_ARTIFACT_NAME))
    .filter((name): name is string => !!name)
    .slice(0, MAX_ARTIFACTS);
}

/**
 * Keep the usable strings out of a list the model returned.
 *
 * @param raw - Whatever it put there / モデルの出力
 * @param max - How many to keep / 残す上限
 * @returns The non-empty entries, bounded / 空でない項目（上限まで）
 */
export function resolveList(raw: unknown, max: number): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item) => asText(item, MAX_OPTION))
    .filter((item): item is string => !!item)
    .slice(0, max);
}

/** Keep the questions that actually offer a choice. */
export function resolveQuestions(raw: unknown): RoadmapQuestion[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((q) => {
      const item = (q ?? {}) as {
        question?: unknown;
        options?: unknown;
        recommended?: unknown;
        recommendedReason?: unknown;
      };
      const question = asText(item.question, MAX_TITLE);
      const options = Array.isArray(item.options)
        ? item.options.map((o) => asText(o, MAX_OPTION)).filter((o): o is string => !!o)
        : [];
      // One option is not a choice, and none is a free-text box the house
      // rules rule out.
      if (!question || options.length < 2) return null;
      const shown = options.slice(0, 4);
      const proposed = asText(item.recommended, MAX_OPTION);
      const recommended = proposed ? matchRecommendation(proposed, shown) : undefined;
      // A reason with no recommendation would argue for a choice nobody can see.
      const reason = recommended ? asText(item.recommendedReason, MAX_BODY) : undefined;
      return {
        question,
        options: shown,
        ...(recommended ? { recommended } : {}),
        ...(reason ? { recommendedReason: reason } : {}),
      };
    })
    .filter((q): q is RoadmapQuestion => q !== null)
    .slice(0, MAX_ROADMAP_QUESTIONS);
}
