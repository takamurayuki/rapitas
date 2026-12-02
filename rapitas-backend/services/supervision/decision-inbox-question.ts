/**
 * Decision inbox: question classifier
 *
 * The one answer to "does this waiting question need a person?", shared by
 * the inbox list and the no-reply auto-answer so the two never disagree.
 */
import { securityQuestionItem } from './decision-inbox-security';
import { specDecisionItems } from './decision-inbox-spec';

/**
 * Whether a waiting question round must be left for a person: any option of
 * any question is marked `mutatesGate` / `requiresOperatorAction`, or it is a
 * security-related intake question.
 *
 * @param content - question.md body / 質問本文
 * @returns True when a person must answer / 人の回答が必要ならtrue
 */
export function questionNeedsHuman(content: string): boolean {
  return specDecisionItems(0, content).length > 0 || securityQuestionItem(0, '', content) !== null;
}
