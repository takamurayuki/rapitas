/**
 * ReviewSpecRoutes
 *
 * The window that reviews a generated specification for the "generate
 * CLAUDE.md" screen. It replaces a Next.js API route, which does not exist in
 * the static-export desktop build.
 */
import { Elysia } from 'elysia';
import { REVIEW_SPEC_PATH } from '../../../config/server-timeouts';
import { reviewSpec, type ReviewSpecDeps } from '../../../services/claude-md';

/**
 * Build the route.
 *
 * @param deps - Replace the outbound calls in tests / テストで外部呼び出しを差し替える
 * @returns Elysia instance with the window / 窓口を持つインスタンス
 */
export function createReviewSpecRoutes(deps: ReviewSpecDeps = {}) {
  return new Elysia().post(
    REVIEW_SPEC_PATH,
    async ({ body, request, set }) => {
      // Elysia skips the parser when there is no Content-Type; the stream is unread then.
      const raw = typeof body === 'string' ? body : await request.text();
      const reply = await reviewSpec(raw, deps);
      set.status = reply.status;
      return reply.body;
    },
    // NOTE: No body schema, and the body is taken as text: Elysia's parser and
    // validator answer 400 where the contract is 500.
    { parse: ({ request }: { request: Request }) => request.text() },
  );
}

export default createReviewSpecRoutes();
