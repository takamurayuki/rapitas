/**
 * roadmap-artifacts
 *
 * Puts the step that makes or gets something before the step that uses it, adding
 * one when none does, and fits the result to the step limit. Reads only the
 * structured `uses` / `produces` / `obtain` fields, never the wording of a step.
 */
import { composeDescription } from './criteria-proposal';
import { nameKey as key } from './official-period';
import type { ExamFacts } from './research-official';
import { resolveSteps } from './roadmap-resolve';
import type { DraftStep } from './roadmap-types';

/** Room for the listed titles; the commit refuses a description over 2000 characters. */
const MAX_MERGED_LIST = 1500;

/** The things a step needs from another step. */
function needs(step: DraftStep): string[] {
  const own = new Set((step.produces ?? []).map(key));
  return [...(step.uses ?? []), ...(step.obtain ?? [])].filter((name) => !own.has(key(name)));
}

/**
 * The things to obtain that no step produces — the ones a step gets added for.
 *
 * @param steps - The drafted steps / 下書きの手順
 * @returns Their names, one per thing / 入手物の名前（重複なし）
 */
export function obtainedNames(steps: DraftStep[]): string[] {
  const produced = new Set(steps.flatMap((s) => s.produces ?? []).map(key));
  const names = new Map<string, string>();
  for (const name of steps.flatMap((s) => s.obtain ?? [])) {
    if (!produced.has(key(name)) && !names.has(key(name))) names.set(key(name), name);
  }
  return [...names.values()];
}

/** The step added for something no step makes: get it, or make it. */
function supplyStep(
  name: string,
  isObtained: boolean,
  material: NonNullable<ExamFacts['materials']>[number] | undefined,
  dates: { today: Date; isDevelopment?: boolean },
): DraftStep {
  const source = material
    ? `\n公式の記述: 「${material.quote}」（出典: ${material.sourceUrl}）`
    : '';
  const text = isObtained
    ? {
        title: `${name}を入手する`,
        action: `後の手順で使う「${name}」を入手する${source}`,
        done: [`${name}を手元に用意した`, `${name}を開いて確認した`, '入手元を1件書き留めた'],
      }
    : {
        title: `${name}を作る`,
        action: `後の手順で使う「${name}」を作る`,
        done: [`${name}が保存されている`, `${name}を開いて確認した`, '中身が1件以上ある'],
      };
  const [step] = resolveSteps([{ ...text, produces: [name] }], dates);
  return step;
}

/** A step made to come before `user` may be neither later nor in a later milestone. */
function notAfter(step: DraftStep, user: DraftStep): DraftStep {
  const out = { ...step };
  if (user.dueDate && (!out.dueDate || out.dueDate > user.dueDate)) out.dueDate = user.dueDate;
  if (
    user.milestoneIndex !== undefined &&
    (out.milestoneIndex === undefined || out.milestoneIndex > user.milestoneIndex)
  ) {
    out.milestoneIndex = user.milestoneIndex;
  }
  return out;
}

/**
 * Order the steps so everything used has been made by an earlier step.
 *
 * @param steps - The drafted steps / 下書きの手順
 * @param dates - Today and the theme kind, for an added step / 追加手順の生成条件
 * @param materials - Official publication passages, for an added step / 入手物の公式の出典
 * @returns The steps in order; a cycle keeps its drafted order / 並べ替えた手順
 */
export function orderByArtifacts(
  steps: DraftStep[],
  dates: { today: Date; isDevelopment?: boolean },
  materials: NonNullable<ExamFacts['materials']> = [],
): DraftStep[] {
  const obtained = new Set(steps.flatMap((s) => s.obtain ?? []).map(key));
  const producers = new Map<string, number>();
  steps.forEach((step, i) => {
    for (const name of step.produces ?? []) {
      if (!producers.has(key(name))) producers.set(key(name), i);
    }
  });

  /** Whether step `from` needs step `target`, directly or through others. */
  const dependsOn = (from: number, target: number, seen = new Set<number>()): boolean =>
    needs(steps[from]).some((name) => {
      const next = producers.get(key(name));
      if (next === undefined || seen.has(next)) return false;
      seen.add(next);
      return next === target || dependsOn(next, target, seen);
    });

  const emitted = new Set<number>();
  const made = new Set<string>();
  const out: DraftStep[] = [];
  const emit = (index: number, step: DraftStep) => {
    emitted.add(index);
    for (const name of needs(step)) {
      if (made.has(key(name))) continue;
      const producer = producers.get(key(name));
      if (producer === undefined) {
        const added = supplyStep(
          name,
          obtained.has(key(name)),
          materials.find((m) => key(m.name) === key(name)),
          dates,
        );
        out.push(notAfter(added, step));
        made.add(key(name));
      } else if (!emitted.has(producer) && !dependsOn(producer, index)) {
        emit(producer, notAfter(steps[producer], step));
      }
    }
    out.push(step);
    for (const name of step.produces ?? []) made.add(key(name));
  };

  steps.forEach((step, i) => {
    if (!emitted.has(i)) emit(i, step);
  });
  return out;
}

/** One step standing for several that must all come before the application. */
function mergeSteps(
  steps: DraftStep[],
  before: DraftStep,
  dates: { today: Date; isDevelopment?: boolean },
): DraftStep {
  const [merged] = resolveSteps(
    [
      {
        title: '申込みの前に必要な物を用意する',
        action: '下の手順を順に行う。',
        done: [
          '下の手順を順にすべて終えた',
          '作る物と入手する物がすべて保存されている',
          '中身を1件ずつ確認した',
        ],
      },
    ],
    dates,
  );
  const room = Math.floor(MAX_MERGED_LIST / steps.length) - 3;
  const list = steps.map((s) => `- ${s.title.slice(0, room)}`).join('\n');
  const produces = steps.flatMap((s) => s.produces ?? []);
  return {
    ...merged,
    description: composeDescription(`下の手順を順に行う。\n${list}`, merged.acceptanceCriteria),
    ...(produces.length > 0 ? { produces } : {}),
    ...(before.dueDate ? { dueDate: before.dueDate } : {}),
    ...(before.milestoneIndex !== undefined ? { milestoneIndex: before.milestoneIndex } : {}),
  };
}

/**
 * Fit ordered steps to the limit without losing the application step. Steps are
 * cut from the end, so every kept step still has what it uses; when what comes
 * before the application alone overflows, those steps become one.
 *
 * @param steps - Steps in artifact order / 成果物順に並んだ手順
 * @param max - The step limit, at least 2 / 手順の上限
 * @param dates - Today and the theme kind, for the merged step / まとめる手順の生成条件
 * @returns The kept steps and what to tell the user / 残した手順と前提に書く文
 */
export function capSteps(
  steps: DraftStep[],
  max: number,
  dates: { today: Date; isDevelopment?: boolean },
): { steps: DraftStep[]; notes: string[] } {
  let kept = steps;
  const notes: string[] = [];
  const apply = steps.findIndex((s) => s.examRole === 'application');
  if (apply >= max) {
    kept = [mergeSteps(steps.slice(0, apply), steps[apply], dates), ...steps.slice(apply)];
    notes.push(`手順は${max}件までのため、申込みの前に行う手順は1件にまとめた`);
  }
  if (kept.length > max) notes.push(`手順は${max}件までのため、後ろの手順を省いた`);
  return { steps: kept.slice(0, max), notes };
}
