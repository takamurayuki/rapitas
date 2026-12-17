'use client';
/**
 * ScreenMockChooser
 *
 * Shows the screen mocks one at a time, large, in sandboxed iframes switched with tabs,
 * and lets a person pick one, or ask for all of them to be redone with a mandatory reason.
 * NOTE: The three-side-by-side list was removed (user request, 2026-12-17): it squeezed
 * each mock too narrow to judge, and the large view had become the only way in.
 * Not responsible for fetching the question or posting the answer.
 */

import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import {
  SCREEN_MOCK_COUNT,
  type ScreenMockBlockReason,
  type ScreenMockItem,
} from './screen-mock-payload';
import type { StructuredSelection } from './workflow-question-utils';
import type { MockComment } from './screen-mock-frame-answer';
import { useScreenMockComments } from './use-screen-mock-comments';
import { ScreenMockViewer } from './ScreenMockViewer';

const NONE_KEY = 'none';
// NOTE: Must equal SCREEN_MOCK_KEYS in rapitas-backend screen-mock-question.ts.
const PROCEED_KEY = 'proceed';
const SEND_COMMENTS_KEY = 'send-comments';
const BACK_TO_THREE_KEY = 'back-to-three';

interface ScreenMockChooserProps {
  /** `screen-mock-r<round>`, sent back as the selection's questionId. */
  questionId: string;
  mocks: ScreenMockItem[];
  submitting: boolean;
  /**
   * Called with the answer text and the single selection; the third argument is passed only
   * when there are comments, so an answer without them is exactly what it always was.
   */
  onSubmit: (answer: string, selections: StructuredSelection[], comments?: MockComment[]) => void;
  /** The check of one re-drawn mock rather than the choice of three. */
  single?: boolean;
  /** Comments of the earlier rounds (single only). */
  priorComments?: MockComment[];
  /** Set by the caller when the payload could not be read; nothing is offered then. */
  blockedReason?: ScreenMockBlockReason;
}

function Chooser({
  questionId,
  mocks,
  submitting,
  onSubmit,
  single,
  priorComments,
}: ScreenMockChooserProps) {
  const t = useTranslations('workflow.screenMock');
  const [choice, setChoice] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [viewing, setViewing] = useState<string>(mocks[0]?.id ?? '');
  const comments = useScreenMockComments();
  // Blocks any second send before the parent flips `submitting`. NOTE: only a
  // `submitting` true->false change clears it; switching mocks must not.
  const sent = useRef(false);

  // NOTE: String.prototype.trim also strips U+3000, which backend trim() treats as blank.
  const trimmed = reason.trim();

  // A failed send flips `submitting` back to false: allow sending again.
  useEffect(() => {
    if (!submitting) sent.current = false;
  }, [submitting]);

  const reject = () => {
    if (sent.current || submitting || trimmed.length === 0) return;
    setChoice(NONE_KEY);
    sent.current = true;
    // The answer is the reason alone: the backend stores the whole answer as the reason.
    onSubmit(trimmed, [{ questionId, selectedKey: NONE_KEY }]);
  };
  const select = (id: string) => {
    const mock = mocks.find((m) => m.id === id);
    if (sent.current || submitting || !mock) return;
    const mine = comments.of(id);
    setChoice(id);
    sent.current = true;
    let answer = t('chosenAnswer', { id: mock.id, summary: mock.summary });
    let key = mock.id;
    if (single) {
      key = mine.length > 0 ? SEND_COMMENTS_KEY : PROCEED_KEY;
      answer = t(mine.length > 0 ? 'singleAnswerSend' : 'singleAnswerProceed');
    }
    const selections = [{ questionId, selectedKey: key }];
    if (mine.length > 0) onSubmit(answer, selections, mine);
    else onSubmit(answer, selections);
  };
  const back = () => {
    if (sent.current || submitting) return;
    sent.current = true;
    onSubmit(t('singleAnswerBack'), [{ questionId, selectedKey: BACK_TO_THREE_KEY }]);
  };

  return (
    <div className="flex flex-col gap-4" data-testid="screen-mock-chooser">
      <ScreenMockViewer
        mocks={mocks}
        currentId={viewing}
        choice={choice}
        submitting={submitting}
        onNavigate={setViewing}
        onSelect={select}
        reason={reason}
        onReasonChange={setReason}
        onReject={reject}
        comments={comments}
        single={single ? { prior: priorComments ?? [], onBack: back } : undefined}
      />
    </div>
  );
}

/**
 * Three-mock chooser. Refuses to offer a choice unless exactly three mocks are
 * present and the caller reports no read problem; a new round resets the state.
 *
 * @param props - See {@link ScreenMockChooserProps}.
 */
export function ScreenMockChooser(props: ScreenMockChooserProps) {
  const t = useTranslations('workflow.screenMock');
  const blocked =
    props.blockedReason ??
    (props.mocks.length !== (props.single ? 1 : SCREEN_MOCK_COUNT) ? 'count' : null);
  if (blocked) {
    return (
      <div
        role="alert"
        className="rounded-lg border border-red-300 bg-red-50 p-3 text-sm text-red-800 dark:border-red-800 dark:bg-red-950/40 dark:text-red-200"
      >
        <p className="font-medium">{t('blockedTitle')}</p>
        <p>{t(`blocked.${blocked}`)}</p>
      </div>
    );
  }
  // key: a new round must not inherit the previous round's selection or reason.
  return <Chooser key={props.questionId} {...props} />;
}
