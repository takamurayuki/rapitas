/**
 * roadmap-exam-rules
 *
 * Fits a certification plan to what the official pages established: no date
 * after the last sitting (of the step's subject, when the pages tell them apart), an application step inside its window, and no dates
 * at all where the limit is unknown or already past. Pure — the lookup is
 * `research-official.ts`.
 */
import type { RoadmapMilestone } from '../goals/roadmap-milestones';
import { nameKey, subjectKey } from './official-period';
import type { ExamFacts } from './research-official';
import { resolveSteps } from './roadmap-resolve';
import type { DraftStep } from './roadmap-types';

/** Where to look when nothing was confirmed. */
const OFFICIAL_TOP = 'https://www.ipa.go.jp/shiken/';
/** Japan has no summer time, so a fixed offset gives its calendar day. */
const JST_OFFSET_MS = 9 * 60 * 60 * 1000;

/** The parts of a draft these rules may change. */
export interface ExamPlan {
  steps: DraftStep[];
  milestones: RoadmapMilestone[];
  deadline?: string;
  /** Lines to add to the draft's assumptions, never cut to the list limit. */
  notes: string[];
  /** Both periods were confirmed and neither has passed. */
  scheduleConfirmed: boolean;
}

/** The found values, each with its source. */
function foundLines({ application, exam, sittings, finalRound, booking }: ExamFacts): string[] {
  return [
    application &&
      `申込期間 ${application.start}～${application.end}（出典: ${application.sourceUrl}）`,
    exam && `試験の実施期間 ${exam.start}～${exam.end}（出典: ${exam.sourceUrl}）`,
    ...(sittings ?? []).map(
      (s) => `${s.subject}の実施期間 ${s.start}～${s.end}（出典: ${s.sourceUrl}）`,
    ),
    finalRound &&
      `現行の試験制度の最後の回: 「${finalRound.quote}」（出典: ${finalRound.sourceUrl}）`,
    booking && `予約の決まり: 「${booking.quote}」（出典: ${booking.sourceUrl}）`,
  ].filter((line): line is string => !!line);
}

/** What could not be confirmed, or has passed. */
function gapLines(facts: ExamFacts, ended: boolean): string[] {
  const lines = periodGaps(facts, ended);
  if (!facts.finalRound) {
    lines.push('制度の変更（この回が現行制度の最後の回か）は公式のページで確かめられなかった');
  }
  return lines;
}

/** The part of {@link gapLines} about the two periods. */
function periodGaps({ application, exam }: ExamFacts, ended: boolean): string[] {
  if (ended) return ['調べた期間は終了しているため期限を付けていない。次の回の日程を確認する'];
  if (!application && !exam) {
    return ['公式の日程を確かめられなかった（推測の日付は入れていない）'];
  }
  if (!application) return ['申込期間は公式のページで確かめられなかった'];
  if (!exam) {
    return ['試験の実施期間は公式のページで確かめられなかったため、申込み以外の期限を外した'];
  }
  return [];
}

/**
 * What the replaced application steps used and made, so the step taking their
 * place keeps it: later steps may depend on it.
 */
function artifactsOf(steps: DraftStep[]): Pick<DraftStep, 'uses' | 'produces' | 'obtain'> {
  const uses = steps.flatMap((s) => s.uses ?? []);
  const produces = steps.flatMap((s) => s.produces ?? []);
  const obtain = steps.flatMap((s) => s.obtain ?? []);
  return {
    ...(uses.length > 0 ? { uses } : {}),
    ...(produces.length > 0 ? { produces } : {}),
    ...(obtain.length > 0 ? { obtain } : {}),
  };
}

/**
 * Keep "this is obtained" on the steps that use it, so it survives when the
 * application step that said so is dropped.
 */
function keepObtained(step: DraftStep, obtained: string[]): DraftStep {
  const keys = new Set(obtained.map(nameKey));
  const marked = (step.uses ?? []).filter((name) => keys.has(nameKey(name)));
  return marked.length > 0 ? { ...step, obtain: [...(step.obtain ?? []), ...marked] } : step;
}

/** A copy whose date is at most `last`; with no limit, no date. */
function within<T extends { dueDate?: string }>(item: T, last: string | undefined): T {
  const out = { ...item };
  if (!last) delete out.dueDate;
  else if (out.dueDate && out.dueDate > last) out.dueDate = last;
  return out;
}

/**
 * Drop the assumptions the model marked as "check the schedule". Judged by the
 * numbers it answered, never by the wording of an assumption.
 *
 * @param assumptions - The model's assumptions, unchecked / モデルの前提
 * @param indexes - The model's 0-based numbers, unchecked / 日程確認の前提の番号
 * @returns The assumptions without those; unchanged when either is no list / 除いた前提
 */
export function withoutScheduleChecks(assumptions: unknown, indexes: unknown): unknown {
  if (!Array.isArray(assumptions) || !Array.isArray(indexes)) return assumptions;
  return assumptions.filter((_, i) => !indexes.includes(i));
}

/** The step the code adds: apply, or go and check the official schedule. */
function addedStep(
  kind: 'apply' | 'check' | 'next',
  lines: string[],
  dates: { today: Date; isDevelopment?: boolean },
): DraftStep {
  const text = {
    apply: {
      title: '受験を申し込み、試験の日時と会場を予約する',
      action: '公式の案内に従って申込期間内に受験を申し込み、試験の日時と会場を予約する。',
      done: [
        '受験の申込みを完了した',
        '全ての科目の試験日時と会場を予約した',
        '予約内容の控えを保存した',
      ],
    },
    check: {
      title: '公式の試験日程を確認する',
      action: `公式ページ（${OFFICIAL_TOP}）で申込期間、試験の実施期間、制度の変更を確認する。`,
      done: [
        '申込期間を書き留めた',
        '試験の実施期間を書き留めた',
        '制度の変更の有無を書き留めた',
        '出典のURLを1件残した',
      ],
    },
    next: {
      title: '次の回の試験日程を公式ページで確認する',
      action: `公式ページ（${OFFICIAL_TOP}）で次の回があるかと、ある場合はその日程を確認する。`,
      done: [
        '次の回の有無を書き留めた',
        '次の回の申込期間か、無い場合は無いことを書き留めた',
        '出典のURLを1件残した',
      ],
    },
  }[kind];
  const [step] = resolveSteps([{ ...text, action: [text.action, ...lines].join('\n') }], dates);
  return step;
}

/**
 * Apply the official schedule to a drafted plan.
 *
 * @param plan - The drafted steps, milestones and deadline / 下書き
 * @param facts - What the official pages established / 公式ページで確かめた値
 * @param dates - Now and the theme kind / 現在時刻とテーマ種別
 * @returns The corrected plan with its notes / 直した下書きと前提
 */
export function applyExamRules(
  plan: Omit<ExamPlan, 'notes' | 'scheduleConfirmed'>,
  facts: ExamFacts,
  dates: { today: Date; isDevelopment?: boolean },
): ExamPlan {
  const today = new Date(dates.today.getTime() + JST_OFFSET_MS).toISOString().slice(0, 10);
  const { application, exam } = facts;
  const ended = [application, exam].some((p) => p && p.end < today);
  const last = ended ? undefined : exam?.end;
  const applyOn =
    !ended && application ? (application.start > today ? application.start : today) : undefined;

  const drafted = plan.steps.filter((s) => s.examRole !== 'application');
  const replaced = artifactsOf(plan.steps.filter((s) => s.examRole === 'application'));
  const sittings = new Map((facts.sittings ?? []).map((s) => [subjectKey(s.subject), s]));
  const sittingOf = (step: DraftStep) =>
    step.subject ? sittings.get(subjectKey(step.subject)) : undefined;
  /** The latest date a step may carry; undefined means it gets none. */
  const limitOf = (step: DraftStep): string | undefined => {
    const own = sittingOf(step);
    if (ended || !own) return last;
    return own.end < today ? undefined : own.end;
  };
  const steps = drafted.map((s) => keepObtained(within(s, limitOf(s)), replaced.obtain ?? []));
  const milestones = plan.milestones.map((m) => within(m, last));
  let deadline = within({ dueDate: plan.deadline }, last).dueDate;

  const over = drafted.filter((s) => {
    const limit = limitOf(s);
    return !!limit && !!s.dueDate && s.dueDate > limit;
  });
  const clamped =
    !!last &&
    (over.some((s) => limitOf(s) === last) ||
      [...plan.milestones, { dueDate: plan.deadline }].some((x) => x.dueDate && x.dueDate > last));
  const subjectClamps = [
    ...new Set(
      over
        .filter((s) => limitOf(s) !== last)
        .map((s) => sittingOf(s)!)
        .map((s) => `${s.subject}の実施期間の最終日（${s.end}）を超える期限は最終日に直した`),
    ),
  ];
  const passed = ended
    ? []
    : [...sittings.values()]
        .filter((s) => s.end < today)
        .map(
          (s) =>
            `${s.subject}の実施期間（～${s.end}）は終了しているため、その科目の手順の期限は付けていない`,
        );
  if (last && (!deadline || (applyOn && deadline < applyOn))) deadline = last;

  const lines = [...foundLines(facts), ...gapLines(facts, ended)];
  if (ended || !application) {
    steps.unshift(addedStep(ended ? 'next' : 'check', lines, dates));
  } else {
    // With no application step to take their place, the things are made by added steps.
    const made = replaced.produces ? [`この手順で作る物: ${replaced.produces.join('、')}`] : [];
    steps.unshift({
      ...addedStep('apply', [...lines, ...made], dates),
      ...replaced,
      // Marks the step the step limit must never drop.
      examRole: 'application',
      dueDate: applyOn,
    });
  }
  if (milestones.length > 0) steps[0] = { ...steps[0], milestoneIndex: 0 };

  return {
    steps,
    milestones,
    ...(deadline ? { deadline } : {}),
    notes: [
      ...lines,
      ...passed,
      ...(clamped ? [`試験の実施期間の最終日（${last}）を超える期限は最終日に直した`] : []),
      ...subjectClamps,
    ],
    scheduleConfirmed: !ended && !!application && !!facts.exam,
  };
}
