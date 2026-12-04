/**
 * SetupThemeRoutes
 *
 * The window that creates a theme from the generated documents for the
 * "generate CLAUDE.md" screen. It replaces a Next.js API route, which does not
 * exist in the static-export desktop build.
 */
import { Elysia } from 'elysia';
import { setupTheme, type SetupThemeDeps } from '../../../services/claude-md';

/**
 * Build the route.
 *
 * @param deps - Replace the outbound call in tests / テストで外部呼び出しを差し替える
 * @returns Elysia instance with the window / 窓口を持つインスタンス
 */
export function createSetupThemeRoutes(deps: SetupThemeDeps = {}) {
  return new Elysia().post(
    '/claude-md/setup-theme',
    async ({ body, request, set }) => {
      // Elysia skips the parser when there is no Content-Type; the stream is unread then.
      const raw = typeof body === 'string' ? body : await request.text();
      const reply = await setupTheme(raw, deps);
      set.status = reply.status;
      return reply.body;
    },
    // NOTE: No body schema, and the body is taken as text: Elysia's parser and
    // validator answer 400/422 where the contract is 400 or 500 with its own shape.
    { parse: ({ request }: { request: Request }) => request.text() },
  );
}

export default createSetupThemeRoutes();
