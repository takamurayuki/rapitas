/**
 * roadmap-cert-lookup
 *
 * What a certification draft looks up before it is final: the official schedule
 * and the study materials, then a second drafting call that names them. Neither
 * a failed lookup nor a failed redraft stops the draft.
 */
import { sendAIMessage } from '../../utils/ai-client';
import { createLogger } from '../../config/logger';
import { researchOfficialExam, type ExamFacts } from './research-official';
import { researchStudyMaterials } from './research-materials';
import { MATERIAL_RULES, materialList, usableMaterials } from './roadmap-materials';
import { asDayCount, extractJson, resolveSteps, type RawDraft } from './roadmap-resolve';
import type { RoadmapRound, StudyMaterial } from './roadmap-types';

const logger = createLogger('assistant-roadmap-cert');

/** The lookup never stops a draft: a failure reads as "nothing confirmed". */
async function lookUpExam(
  examName: string,
  obtain: string[],
  round: RoadmapRound,
): Promise<ExamFacts> {
  const lookup =
    round.examLookup ??
    ((name: string, things: string[]) => researchOfficialExam(name, {}, things));
  try {
    return await lookup(examName, obtain);
  } catch (err) {
    logger.info({ err }, 'official lookup unavailable');
    return {};
  }
}

/** A failed search reads as "no materials", which the draft then asks about. */
async function lookUpMaterials(examName: string, round: RoadmapRound): Promise<StudyMaterial[]> {
  try {
    return usableMaterials(await (round.materialLookup ?? researchStudyMaterials)(examName));
  } catch (err) {
    logger.info({ err }, 'study material search unavailable');
    return [];
  }
}

/**
 * Draft again with the materials named. The goal, placement and questions stay
 * those of the first draft; the plan itself comes from the second.
 */
async function redraft(
  first: RawDraft,
  request: { systemPrompt: string; message: string },
  today: Date,
): Promise<RawDraft> {
  try {
    const response = await sendAIMessage({
      provider: 'ollama',
      systemPrompt: request.systemPrompt,
      maxTokens: 2560,
      messages: [{ role: 'user', content: request.message }],
    });
    const second = extractJson(response.content);
    if (!second || resolveSteps(second.steps, { today }).length === 0) return first;
    return {
      ...second,
      goal: first.goal,
      themeChoice: first.themeChoice,
      projectChoice: first.projectChoice,
      questions: first.questions,
      examName: first.examName,
      deadlineInDays:
        asDayCount(second.deadlineInDays) !== undefined
          ? second.deadlineInDays
          : first.deadlineInDays,
    };
  } catch (err) {
    logger.info({ err }, 'redraft with materials unavailable');
    return first;
  }
}

/**
 * Look a certification goal up and, when materials were found, redraft with them.
 *
 * @param input - The exam, the things its first draft obtains, and that draft with its request / 試験名・入手物・1回目の下書きと依頼
 * @returns The confirmed facts, the materials, and the draft to plan from / 確かめた値・教材・使う下書き
 */
export async function researchCertification(input: {
  examName: string;
  obtain: string[];
  round: RoadmapRound;
  today: Date;
  first: RawDraft;
  systemPrompt: string;
  message: string;
}): Promise<{ facts: ExamFacts; materials: StudyMaterial[]; raw: RawDraft }> {
  const [facts, materials] = await Promise.all([
    lookUpExam(input.examName, input.obtain, input.round),
    lookUpMaterials(input.examName, input.round),
  ]);
  if (materials.length === 0) return { facts, materials, raw: input.first };
  const raw = await redraft(
    input.first,
    {
      systemPrompt: `${input.systemPrompt}\n\n${MATERIAL_RULES}`,
      message: `${input.message}\n\n${materialList(materials, facts.exam)}`,
    },
    input.today,
  );
  return { facts, materials, raw };
}
