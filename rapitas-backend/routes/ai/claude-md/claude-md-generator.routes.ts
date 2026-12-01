/**
 * ClaudeMdGeneratorRoutes
 *
 * The windows the "generate CLAUDE.md" screen calls. They replace Next.js API
 * routes, which do not exist in the static-export desktop build.
 */
import { Elysia } from 'elysia';
import {
  generateOptionCandidates,
  generateProposals,
  type Ask,
} from '../../../services/claude-md-generator';

// NOTE: No body schema, and the body is taken as text. Elysia's own parser and
// validator answer 400, while the contract is 500 (proposals) or 200 with an
// errorCode (candidates).
const asText = { parse: ({ request }: { request: Request }) => request.text() };

// Elysia skips the parser when there is no Content-Type; the stream is unread then.
const rawBody = (body: unknown, request: Request): Promise<string> | string =>
  typeof body === 'string' ? body : request.text();

/**
 * Build the routes.
 *
 * @param deps - `ask` replaces the model call in tests / テストで AI 呼び出しを差し替える
 * @returns Elysia instance with both windows / 2つの窓口を持つインスタンス
 */
export function createClaudeMdGeneratorRoutes(deps: { ask?: Ask } = {}) {
  return new Elysia({ prefix: '/ai/claude-md' })
    .post(
      '/generate-proposals',
      async ({ body, request, set }) => {
        const reply = await generateProposals(await rawBody(body, request), deps.ask);
        set.status = reply.status;
        return reply.body;
      },
      asText,
    )
    .post(
      '/generate-option-candidates',
      async ({ body, request }) => generateOptionCandidates(await rawBody(body, request), deps.ask),
      asText,
    );
}

export default createClaudeMdGeneratorRoutes();
