/**
 * RoadmapTypes
 *
 * The shape of a drafted plan, shared by the half that invents it, the half
 * that checks it and the route that carries it.
 *
 * Kept apart from both so the checking half can import the shapes without
 * importing the model client, and so a change to the shape shows up in one
 * place rather than three.
 */
import type { RoadmapAnswer } from './roadmap-prompts';
import type { CriteriaQuality, ProposedCriterion } from './criteria-proposal';
import type { RoadmapMilestone } from '../goals/roadmap-milestones';
import type { ExamFacts } from './research-official';

/** The category a theme sits under, or the one to create for a new theme. */
export type CategoryChoice =
  | { kind: 'existing'; id: number; name: string }
  | { kind: 'new'; name: string; icon: string };

/** Where the work should go, once the invented ids are stripped out. */
export type Placement =
  | { kind: 'existing'; id: number; name: string; category?: CategoryChoice }
  | { kind: 'new'; name: string; reason: string; category?: CategoryChoice }
  | { kind: 'none'; reason: string };

/** A book or site to study with, and the page it was found on. */
export interface StudyMaterial {
  name: string;
  kind: 'book' | 'site';
  url: string;
  reason: string;
  /** How much there is (chapters, questions); empty when not established. */
  scope: string;
}

export interface RoadmapStep {
  title: string;
  /**
   * What to do and what counts as done, ready to be read as a task's own
   * description. Composed here rather than on screen so what the user
   * approves is character-for-character what gets created.
   */
  description: string;
  /**
   * The same completion criteria the description lists under `## 完了条件`,
   * as the array `Task.acceptanceCriteria` stores. Never empty: a step the
   * model gave no criteria gets one derived from its title, so the card always
   * shows what the user is agreeing "done" means (companion stage 1).
   */
  acceptanceCriteria: string[];
  /**
   * The same criteria as the card shows them: who checks each, vague hints,
   * whether ラピ added it (design 段B). Draft-only; the commit schema drops it.
   */
  criteriaItems?: ProposedCriterion[];
  /** spec-quality-checker's score for this step's criteria. Draft-only. */
  criteriaQuality?: CriteriaQuality;
  /** When it should be finished, only when a deadline was named (YYYY-MM-DD). */
  dueDate?: string;
  /** Index into `RoadmapDraft.milestones` of the milestone this step builds towards. */
  milestoneIndex?: number;
  /** The study materials this step is about. Draft-only; the commit schema drops it. */
  materialNames?: string[];
}

/**
 * A step while the draft is being built. The extra fields drive the ordering
 * and schedule rules and are removed before the draft is returned.
 */
export interface DraftStep extends RoadmapStep {
  /** Things this step needs that another step makes. */
  uses?: string[];
  /** Things this step makes. */
  produces?: string[];
  /** Things this step needs that the user gets rather than makes. */
  obtain?: string[];
  /** The one exam subject this step is for, when it is for only one. */
  subject?: string;
  /** Set on the step that applies for the exam. */
  examRole?: 'application';
}

export interface RoadmapQuestion {
  question: string;
  options: string[];
  recommended?: string;
  recommendedReason?: string;
}

export interface RoadmapDraft {
  /** The goal as she understood it, so a misreading shows before any work. */
  goal: string;
  themeChoice: Placement;
  projectChoice: Placement;
  questions: RoadmapQuestion[];
  steps: RoadmapStep[];
  /**
   * The milestones (節目) between the goal and its steps. Empty unless the
   * work is filed under a project: a milestone belongs to a project.
   */
  milestones: RoadmapMilestone[];
  /** The deadline the request implied, as a date (YYYY-MM-DD). */
  deadline?: string;
  /** What the plan takes for granted, for the note rather than the tasks. */
  assumptions: string[];
  /**
   * What to weigh the candidates on, when the goal is a choice.
   *
   * Axes only, never the candidates' own facts: she cannot look anything up
   * from here, so a filled-in comparison would be invented. The note gets a
   * table with these as columns for the user to fill.
   */
  comparisonAxes: string[];
  /** Materials of a certification plan, each with its source; absent when none. */
  studyMaterials?: StudyMaterial[];
  /** Whether `deadline` rests on the officially confirmed sitting period. */
  deadlineFromExam?: boolean;
}

/** What the second round needs that the first one did not. */
export interface RoadmapRound {
  /** What the user picked, which turns this into the final round. */
  answers?: RoadmapAnswer[];
  /** Overridable so a date assertion means the same thing every day. */
  today?: Date;
  /** Overridable schedule lookup; the official pages by default. */
  examLookup?: (examName: string, obtain: string[]) => Promise<ExamFacts>;
  /** Overridable material search; the web search by default. */
  materialLookup?: (examName: string) => Promise<StudyMaterial[]>;
}
