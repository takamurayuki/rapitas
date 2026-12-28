/**
 * RoadmapDraft
 *
 * Turning "I want to do X" into a plan: where the work belongs, what it
 * breaks into, and what ラピ still needs to be told.
 *
 * Writes nothing. That is what makes it safe to let a model shape the whole
 * thing — the goal it restates, the placement it proposes, the steps it
 * invents and the questions it asks are all shown before a second, confirmed
 * call creates anything. A bad draft costs attention; it cannot cost data.
 *
 * Themes and projects are proposed independently, because that is what they
 * are. A task carries `themeId` and `projectId` side by side with no relation
 * between the two: a theme is where the work happens (its repository, branch
 * and auto-run scope) and a project is which body of work it belongs to (it
 * carries the milestones). The request's flow reads as a hierarchy; the data
 * model has none, and inventing one here would put tasks in the wrong place
 * for the rest of the app.
 *
 * Two rounds, not a conversation: ラピ has no memory between messages, so
 * the first round asks everything it needs at once and the second is handed
 * the answers back. The first version of this had only one round — it asked
 * good questions and then ignored them, because the plan had already been
 * drafted before the user answered anything. Whatever they picked, the same
 * tasks were created.
 *
 * The questions follow the house rules the workflow already uses — two to
 * four choices, with a recommendation and a reason for it, because a choice
 * offered without one hands the decision back without helping make it.
 *
 * A certification goal is additionally checked against the official schedule
 * (`research-official.ts`): the model is not the source of those dates. Its
 * study materials are searched for and the plan is drafted again naming them
 * (`roadmap-cert-lookup.ts`).
 *
 * Not responsible for creating anything — see the commit half.
 */
import { sendAIMessage } from '../../utils/ai-client';
import { buildCompanionContext } from './companion-context';
import { createLogger } from '../../config/logger';
import {
  INTERVIEW_PROMPT,
  PLAN_PROMPT,
  MAX_ROADMAP_STEPS,
  MAX_ROADMAP_QUESTIONS,
  buildRoadmapMessage,
  type CategoryRef,
  type NamedRef,
  type RoadmapAnswer,
} from './roadmap-prompts';
import {
  asDayCount,
  asText,
  dayAfter,
  extractJson,
  resolveList,
  resolvePlacement,
  resolveQuestions,
  resolveSteps,
  MAX_TITLE,
  composeDescription,
  type RawDraft,
} from './roadmap-resolve';
import { attachCategory } from './roadmap-category';
import { capSteps, obtainedNames, orderByArtifacts } from './roadmap-artifacts';
import { applyExamRules, withoutScheduleChecks } from './roadmap-exam-rules';
import type { ExamFacts } from './research-official';
import { researchCertification } from './roadmap-cert-lookup';
import { materialQuestions, replaceGenericNames, stepMaterialNames } from './roadmap-materials';
import { promoteNoneToGoal } from './roadmap-goal-rule';
import { resolveRoadmapMilestones, stepMilestoneIndexes } from '../goals/roadmap-milestones';
import type {
  DraftStep,
  Placement,
  RoadmapDraft,
  RoadmapQuestion,
  RoadmapRound,
  RoadmapStep,
  StudyMaterial,
} from './roadmap-types';

const logger = createLogger('assistant-roadmap');

/** Most assumptions or comparison axes one plan may carry into the note. */
const MAX_NOTE_ITEMS = 6;

// Re-exported so every importer still has one place to ask for the roadmap
// shapes, whichever file now defines them.
export { MAX_ROADMAP_STEPS, MAX_ROADMAP_QUESTIONS, composeDescription };
export type {
  NamedRef,
  RoadmapAnswer,
  Placement,
  RoadmapDraft,
  RoadmapQuestion,
  RoadmapRound,
  RoadmapStep,
};
/** A step as the card and the commit see it. */
function publicStep(step: DraftStep): RoadmapStep {
  const out = { ...step };
  delete out.uses;
  delete out.produces;
  delete out.obtain;
  delete out.subject;
  delete out.examRole;
  return out;
}

/**
 * Draft a plan for something the user wants to do.
 *
 * @param text - What they said they want / やりたいこと
 * @param world - The themes, projects and categories that exist / 既存のテーマ・プロジェクト・カテゴリ
 * @param round - The answers from the first round, if this is the second / 1巡目の回答
 * @returns The plan, or null when nothing usable came back / 計画（作れなければ null）
 */
export async function draftRoadmap(
  text: string,
  world: { themes: NamedRef[]; projects: NamedRef[]; categories?: CategoryRef[] },
  round: RoadmapRound = {},
): Promise<RoadmapDraft | null> {
  const utterance = text.trim();
  if (!utterance) return null;

  const today = round.today ?? new Date();
  const answers = round.answers ?? [];
  const isFinal = answers.length > 0;

  const systemPrompt = isFinal ? PLAN_PROMPT : INTERVIEW_PROMPT;
  let message = '';
  let raw: RawDraft | null = null;
  try {
    message = buildRoadmapMessage({
      text: utterance,
      themes: world.themes,
      projects: world.projects,
      categories: world.categories,
      today,
      context: await buildCompanionContext(),
      ...(isFinal ? { answers } : {}),
    });
    const response = await sendAIMessage({
      provider: 'ollama',
      systemPrompt,
      maxTokens: 2560,
      messages: [{ role: 'user', content: message }],
    });
    raw = extractJson(response.content);
  } catch (err) {
    logger.info({ err }, 'roadmap drafting unavailable');
    return null;
  }
  if (!raw) return null;

  // Looked up before anything is resolved: the redraft replaces the plan.
  const examName = asText(raw.examName, MAX_TITLE);
  const provisional = examName ? resolveSteps(raw.steps, { today }) : [];
  let facts: ExamFacts | undefined;
  let studyMaterials: StudyMaterial[] = [];
  if (examName && provisional.length > 0) {
    const obtain = obtainedNames(provisional);
    const request = { first: raw, systemPrompt, message };
    const found = await researchCertification({ examName, obtain, round, today, ...request });
    ({ facts, materials: studyMaterials, raw } = found);
  }

  const deadlineInDays = asDayCount(raw.deadlineInDays);
  // NOTE: Resolved before the steps — their criteria are checked by the theme's kind.
  // A new theme is created with isDevelopment's schema default (false), so it counts as
  // non-development; an existing one missing the flag, or no theme, keeps development rules.
  const themeChoice = attachCategory(
    resolvePlacement(raw.themeChoice, world.themes, 'new'),
    raw.themeChoice,
    world.themes,
    world.categories ?? [],
  );
  const isDevelopment =
    themeChoice.kind === 'new'
      ? false
      : themeChoice.kind === 'existing'
        ? world.themes.find((t) => t.id === themeChoice.id)?.isDevelopment !== false
        : undefined;
  const drafted = resolveSteps(raw.steps, {
    today,
    ...(deadlineInDays !== undefined ? { deadlineInDays } : {}),
    ...(isDevelopment !== undefined ? { isDevelopment } : {}),
  });
  const steps = replaceGenericNames(drafted, studyMaterials);
  // Asking again once the answers are in is a loop with no exit, and the
  // screen has no second place to put the model's questions. The one question
  // added for unnamed materials is never repeated once answered.
  const questions = isFinal ? [] : resolveQuestions(raw.questions);
  if (facts) {
    questions.push(...materialQuestions(studyMaterials, drafted, { answers, questions }));
  }
  // A plan with nothing to do is not a plan — but round one was asked for
  // questions, not a plan ("steps は暫定" in INTERVIEW_PROMPT), so an empty
  // provisional plan is not a failure there. Requiring steps discarded the
  // questions the model had correctly produced and reported the whole round
  // as unreachable: the first click of every consultation, dead 3 live tries
  // out of 3 (#1283). The final round has nothing left to ask, so `questions`
  // is empty there and cannot rescue a plan that really is empty.
  if (steps.length === 0 && questions.length === 0) return null;

  const goal = asText(raw.goal, MAX_TITLE) ?? utterance.slice(0, MAX_TITLE);
  const projectChoice = promoteNoneToGoal(
    resolvePlacement(raw.projectChoice, world.projects, 'none'),
    goal,
    steps.length,
  );
  // Milestones live under a project (the goal); with no project there is
  // nowhere to put them, so the plan stays a flat list of steps.
  const milestones =
    projectChoice.kind === 'none'
      ? []
      : resolveRoadmapMilestones(raw.milestones, {
          today,
          ...(deadlineInDays !== undefined ? { deadlineInDays } : {}),
        });
  const indexes = stepMilestoneIndexes(raw.steps, milestones.length);
  const dates = { today, ...(isDevelopment !== undefined ? { isDevelopment } : {}) };
  let plan: { steps: DraftStep[]; milestones: typeof milestones; deadline?: string } = {
    steps: steps.map((step, i) =>
      indexes[i] !== undefined ? { ...step, milestoneIndex: indexes[i] } : step,
    ),
    milestones,
    ...(deadlineInDays !== undefined ? { deadline: dayAfter(today, deadlineInDays) } : {}),
  };
  let assumed = raw.assumptions;
  let examNotes: string[] = [];
  let publications: ExamFacts['materials'];
  if (examName && facts && steps.length > 0) {
    const { notes, scheduleConfirmed, ...checked } = applyExamRules(plan, facts, dates, examName);
    plan = checked;
    examNotes = notes;
    publications = facts.materials;
    if (scheduleConfirmed) {
      assumed = withoutScheduleChecks(assumed, raw.scheduleAssumptions);
    }
  }
  // Added after resolveList, whose length cap would cut the source URLs.
  const assumptions = [...resolveList(assumed, MAX_NOTE_ITEMS), ...examNotes];
  // NOTE: Ordered after the exam rules, which drop and add steps: ordering first
  // left a use behind when the step that made the thing was dropped.
  const ordered = orderByArtifacts(plan.steps, dates, publications);
  const capped = capSteps(ordered, MAX_ROADMAP_STEPS, dates);
  assumptions.push(...capped.notes);
  const draft: RoadmapDraft = {
    goal,
    themeChoice,
    projectChoice,
    questions,
    steps: capped.steps.map((step) => {
      const materialNames = stepMaterialNames(step, studyMaterials);
      return { ...publicStep(step), ...(materialNames.length > 0 ? { materialNames } : {}) };
    }),
    milestones: plan.milestones,
    assumptions,
    comparisonAxes: resolveList(raw.comparisonAxes, MAX_NOTE_ITEMS),
    ...(plan.deadline ? { deadline: plan.deadline } : {}),
    // The exam rules keep a deadline on a certification plan only when the
    // official sitting period was confirmed and has not passed.
    ...(studyMaterials.length > 0
      ? { studyMaterials, deadlineFromExam: !!(plan.deadline && facts?.exam) }
      : {}),
  };

  logger.info(
    {
      final: isFinal,
      steps: steps.length,
      milestones: milestones.length,
      questions: draft.questions.length,
      theme: draft.themeChoice.kind,
      deadline: draft.deadline ?? null,
    },
    'roadmap drafted',
  );
  return draft;
}
