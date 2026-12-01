/**
 * GenerateClaudeMdRoutes
 *
 * The window that generates the document package for the "generate CLAUDE.md"
 * screen. It replaces a Next.js API route, which does not exist in the
 * static-export desktop build.
 */
import { Elysia } from 'elysia';
import { createLogger } from '../../../config/logger';
import { GENERATE_CLAUDE_MD_PATH } from '../../../config/server-timeouts';
import { aiRateLimiter } from '../../../middleware/rate-limiter';
import { generateDocumentPackage } from '../../../services/claude-md-generator';
import type { ClaudeMdRequest } from '../../../services/claude-md-generator';

const log = createLogger('claude-md-generator:generate-claude-md');

export default new Elysia().post(
  GENERATE_CLAUDE_MD_PATH,
  async ({ body, request, headers, set }) => {
    try {
      // Elysia skips the parser when there is no Content-Type; the stream is unread then.
      const raw = typeof body === 'string' ? body : await request.text();
      return await generateDocumentPackage(JSON.parse(raw) as ClaudeMdRequest, {
        // NOTE: Shares /ai/chat's bucket. The limiter gets a throwaway `set`
        // because over the limit this window answers 200 with the fallback.
        allowAiCall: () => aiRateLimiter({ headers: {} }, headers['x-forwarded-for'] || 'local'),
      });
    } catch (error) {
      log.error({ err: error }, 'Error generating document package');
      set.status = 500;
      return { error: 'ドキュメントの生成に失敗しました' };
    }
  },
  // NOTE: No body schema, and the body is taken as text: Elysia's parser and
  // validator answer 400 where the contract is 500.
  { parse: ({ request }: { request: Request }) => request.text() },
);
