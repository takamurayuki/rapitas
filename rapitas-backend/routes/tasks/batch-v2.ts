import { Elysia, t } from 'elysia';
import { cacheService } from '../../services/core/cache-service';
import { performanceMonitoring } from '../../middleware/performance';
import { requestHandlers, type HandlerContext } from './batch-v2-handlers';

interface BatchResult {
  id: string;
  status: number;
  body?: string | object;
  error?: string;
  cached?: boolean;
  executionTime?: number;
}

class BatchProcessor {
  private concurrencyLimit: number;
  // NOTE: Removed unused `queue` member — processRequests chunks its input
  // directly and nothing ever enqueued to it (noUnusedLocals).

  constructor(concurrencyLimit = 10) {
    this.concurrencyLimit = concurrencyLimit;
  }

  async processRequests(
    requests: Array<{
      id: string;
      method: string;
      url: string;
      body?: unknown;
    }>,
  ): Promise<BatchResult[]> {
    const promises = requests.map((request) => this.createRequestProcessor(request));

    // Process with concurrency limit
    const results: BatchResult[] = [];

    for (let i = 0; i < promises.length; i += this.concurrencyLimit) {
      const batch = promises.slice(i, i + this.concurrencyLimit);
      const batchResults = await Promise.all(batch.map((fn) => fn()));
      results.push(...batchResults);
    }

    return results;
  }

  private createRequestProcessor(request: {
    id: string;
    method: string;
    url: string;
    body?: unknown;
  }) {
    return async (): Promise<BatchResult> => {
      const startTime = performance.now();

      try {
        const urlParts = request.url.split('?');
        const pathParts = urlParts[0].replace(/^\//, '').split('/');
        const query = urlParts[1] ? Object.fromEntries(new URLSearchParams(urlParts[1])) : {};

        const handlerKey = this.buildHandlerKey(request.method, pathParts);
        const handler = this.findHandler(handlerKey);

        if (!handler) {
          throw new Error(`No handler found for ${request.method} ${request.url}`);
        }

        const result = await handler.handler({
          params: handler.params,
          query,
          body: request.body,
        });

        const executionTime = performance.now() - startTime;

        return {
          id: request.id,
          status: 200,
          body: result as string | object,
          // NOTE: result can be `null` (e.g. GET /tasks/:id for a missing task) —
          // `null.cached` throws, which used to bounce this branch into the catch
          // block and turn a legitimate 200/null response into a 500.
          cached: (result as { cached?: boolean } | null)?.cached || false,
          executionTime,
        };
      } catch (error: unknown) {
        const executionTime = performance.now() - startTime;
        // NOTE(#1335): `statusCode` first. AppError (and so every
        // ValidationError / NotFoundError in this codebase) carries its status
        // as `statusCode`; reading only `status` meant EVERY deliberate error
        // a handler threw was reported as a 500. `status` is kept as a
        // fallback for plain objects that use that name.
        const err = error as { statusCode?: number; status?: number; message?: string };
        return {
          id: request.id,
          status: err.statusCode ?? err.status ?? 500,
          error: err.message || 'Internal server error',
          executionTime,
        };
      }
    };
  }

  private buildHandlerKey(method: string, pathParts: string[]): string {
    // NOTE: Do NOT pre-substitute numeric segments to ':id' here. Doing so made
    // this key collide with the registered pattern string itself (e.g.
    // "GET:/tasks/5" -> "GET:/tasks/:id"), which hit the `requestHandlers.has()`
    // exact-match branch in findHandler() and returned `params: {}` — silently
    // discarding the real id and turning every /tasks/:id lookup into
    // `where: { id: NaN }`. Keeping the raw value here forces parameterized
    // routes through the regex fallback in findHandler(), which extracts the
    // real id correctly.
    return `${method}:/${pathParts.join('/')}`;
  }

  private findHandler(key: string): {
    handler: (params: HandlerContext) => Promise<unknown>;
    params: Record<string, string>;
  } | null {
    if (requestHandlers.has(key)) {
      return { handler: requestHandlers.get(key)!, params: {} };
    }

    for (const [pattern, handler] of Array.from(requestHandlers)) {
      const regex = this.patternToRegex(pattern);
      const match = key.match(regex);

      if (match) {
        const params: Record<string, string> = {};
        const paramNames = pattern.match(/:(\w+)/g);

        if (paramNames) {
          paramNames.forEach((param, index) => {
            const paramName = param.substring(1);
            params[paramName] = match[index + 1];
          });
        }

        return { handler, params };
      }
    }

    return null;
  }

  private patternToRegex(pattern: string): RegExp {
    const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/:(\w+)/g, '(\\w+)');
    return new RegExp(`^${escaped}$`);
  }
}

const batchProcessor = new BatchProcessor();

export const batchRoutesV2 = new Elysia({ prefix: '/batch/v2' })
  .use(performanceMonitoring)
  .post(
    '/',
    async (context) => {
      const { body, set } = context;
      const typedBody = body as {
        requests: Array<{
          id: string;
          method: string;
          path: string;
          params?: unknown;
        }>;
      };
      const results = await batchProcessor.processRequests(
        typedBody.requests.map((req) => ({
          id: req.id,
          method: req.method,
          url: req.path,
          body: req.params,
        })),
      );

      const totalTime = results.reduce((sum, r) => sum + (r.executionTime || 0), 0);
      const cachedCount = results.filter((r) => r.cached).length;

      set.headers['x-batch-total-time'] = `${totalTime.toFixed(2)}ms`;
      set.headers['x-batch-cached-count'] = cachedCount.toString();

      return {
        results,
        metadata: {
          totalRequests: results.length,
          successCount: results.filter((r) => r.status === 200).length,
          errorCount: results.filter((r) => r.status !== 200).length,
          cachedCount,
          totalExecutionTime: totalTime,
          // NOTE: an empty `requests` array made this 0/0 = NaN, which
          // JSON.stringify silently drops to `null` in the response body.
          averageExecutionTime: results.length > 0 ? totalTime / results.length : 0,
        },
      };
    },
    {
      body: t.Object({
        requests: t.Array(
          t.Object({
            id: t.String(),
            method: t.Union([
              t.Literal('GET'),
              t.Literal('POST'),
              t.Literal('PUT'),
              t.Literal('PATCH'),
              t.Literal('DELETE'),
            ]),
            path: t.String(),
            params: t.Optional(t.Any()),
          }),
        ),
      }),
      detail: {
        tags: ['Batch'],
        summary: 'Optimized batch API with caching and parallel processing',
        description:
          'Process multiple API requests with intelligent caching, parallel execution, and performance monitoring',
      },
    },
  )
  .get(
    '/stats',
    async () => {
      const cacheStats = cacheService.getStats();
      return {
        cache: cacheStats,
        handlers: Array.from(requestHandlers.keys()),
      };
    },
    {
      detail: {
        tags: ['Batch'],
        summary: 'Get batch processing statistics',
        description: 'View cache hit rates and registered handlers',
      },
    },
  );
