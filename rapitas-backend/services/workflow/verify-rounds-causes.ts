/**
 * verify-rounds-causes
 *
 * Constants of the many-rounds question (task 1953). No imports: the timeout readers that
 * only need an id or a cause must not load the database module through verify-rounds-count.ts.
 */

/** Transition cause of the question that stops the fourth bounce. */
export const VERIFY_ROUNDS_QUESTION_CAUSE = 'verify_rounds_question';

/** Transition cause recorded when the answer is 「続ける」; it silences later questions until a re-approval. */
export const VERIFY_ROUNDS_CONTINUE_CAUSE = 'verify_rounds_continue';

/**
 * Transition cause of the answer itself. Not `question_resolved`: that cause opens a new repair
 * window, which would hand back the bounces already spent.
 */
export const VERIFY_ROUNDS_ANSWERED_CAUSE = 'verify_rounds_answered';

/** Reason recorded when the answer is 「止める」. */
export const VERIFY_MANY_ROUNDS_REASON = 'verify_many_rounds';

/** Id of the question inside its options block. */
export const VERIFY_ROUNDS_QUESTION_ID = 'verify_rounds';
