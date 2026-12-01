/**
 * ClaudeMdGeneratorOptionCandidates
 *
 * Shapes the answer of the generate-option-candidates window. Moved unchanged
 * from the Next.js route of the same name; the prompt and parser live in
 * ./candidates, HTTP wiring in routes/ai/claude-md.
 */
import { createLogger } from '../../config/logger';
import { askAi, type Ask } from './ai-call';
import {
  buildCandidatePrompt,
  parseCandidates,
  normalizeConcept,
  type CandidateLevel,
  type OptionCandidate,
} from './candidates';

const log = createLogger('claude-md-generator:option-candidates');

/**
 * Shorter than generate-proposals' 60s: these candidates only decorate a screen
 * that already works without them, so a slow model must not make the user wait.
 */
const AI_TIMEOUT_MS = 25_000;

const LEVELS: readonly CandidateLevel[] = ['genre', 'subs', 'elements'];

interface CandidateRequest {
  /** The user's own words about what they want to build. / 題材 */
  concept?: string;
  level?: string;
  /** Picks made so far, to keep later levels on-topic. / これまでの選択 */
  picked?: { genre?: string; subs?: string[] };
}

/** What the window returns; candidates are always present, possibly empty. */
export interface CandidateResponse {
  candidates: OptionCandidate[];
  /** Set when candidates could not be produced. / 取得できなかった理由 */
  errorCode?:
    | 'no_concept'
    | 'bad_level'
    | 'parse_failed'
    | 'server_error'
    | 'timeout'
    | 'connection_failed';
}

/**
 * Propose selectable options from the user's description of the app.
 *
 * Always yields a (possibly empty) list and never throws: the wizard shows its
 * static catalog alongside these, so an empty result is a thinner screen rather
 * than a failure. The caller distinguishes the cases via `errorCode`.
 *
 * @param rawBody - Unparsed request body / 未解析の要求本文
 * @param ask - Model call / AI の呼び出し
 * @returns Candidates, with `errorCode` when there are none / 候補と理由
 */
export async function generateOptionCandidates(
  rawBody: string,
  ask: Ask = askAi,
): Promise<CandidateResponse> {
  try {
    const body = JSON.parse(rawBody) as CandidateRequest;
    const concept = normalizeConcept(body.concept);
    if (!concept) return { candidates: [], errorCode: 'no_concept' };

    const level = LEVELS.find((l) => l === body.level);
    if (!level) return { candidates: [], errorCode: 'bad_level' };

    const context: string[] = [`作りたいもの: ${concept}`];
    if (body.picked?.genre) context.push(`選んだ領域: ${body.picked.genre}`);
    if (body.picked?.subs?.length) context.push(`選んだ切り口: ${body.picked.subs.join(', ')}`);

    try {
      const result = await ask({
        message: context.join('\n'),
        systemPrompt: buildCandidatePrompt(level),
        timeoutMs: AI_TIMEOUT_MS,
      });

      if (result.kind !== 'ok') {
        log.warn('AI returned no reply for option candidates');
        return { candidates: [], errorCode: 'server_error' };
      }

      const candidates = parseCandidates(result.text);
      if (candidates.length === 0) {
        log.warn('Option candidates could not be parsed from the AI reply');
        return { candidates: [], errorCode: 'parse_failed' };
      }
      return { candidates };
    } catch (aiError) {
      const timedOut = aiError instanceof DOMException && aiError.name === 'TimeoutError';
      log.warn({ err: aiError }, 'Option candidate generation failed');
      return { candidates: [], errorCode: timedOut ? 'timeout' : 'connection_failed' };
    }
  } catch (error) {
    // A malformed request body still answers 200 with no candidates: the screen
    // this feeds is usable without them, and a 500 would surface as a broken
    // wizard rather than a missing suggestion block.
    log.error({ err: error }, 'Error generating option candidates');
    return { candidates: [], errorCode: 'server_error' };
  }
}
