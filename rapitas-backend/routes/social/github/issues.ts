/**
 * GitHub Issue Routes
 *
 * Issue list/detail, comments, task creation from issue, concern import/publish.
 * Includes the concern bridge endpoints (publish and import).
 */
import { Elysia, t } from 'elysia';
import { prisma } from '../../../config/database';
import { GitHubService } from '../../../services/core/github-service';
import {
  publishConcernToIssue,
  importIssueAsConcern,
  resolveConcernIntegration,
} from '../../../services/github/concern-bridge';
import { resolveIssueOrThrow } from '../../../services/github/resource-guard';
import { makeOwnerRepoString } from '../../../services/github/owner-repo';
import { githubSchemas } from '../../../schemas/github.schema';
import { parseId } from '../../../middleware/error-handler';
import { withThemeGoal } from '../../../services/task/task-theme-goal';

const githubService = new GitHubService(prisma);

export const issueRoutes = new Elysia()
  // Get Issue list
  .get('/integrations/:id/issues', async (context) => {
    const { id } = context.params as { id: string };
    const { state, fromGitHub } = context.query as { state?: string; fromGitHub?: string };

    if (fromGitHub === 'true') {
      const integration = await prisma.gitHubIntegration.findUnique({
        where: { id: parseId(id, 'integration ID') },
      });
      if (!integration) return [];
      const repo = makeOwnerRepoString(integration.ownerName, integration.repositoryName);
      return await githubService.getIssues(repo, (state as 'open' | 'closed' | 'all') || 'open');
    }

    return await prisma.gitHubIssue.findMany({
      where: {
        integrationId: parseId(id, 'integration ID'),
        // Match either case: rows synced/published before state was normalized
        // may be stored UPPERCASE ("OPEN"), so the "open" filter must still find
        // them. (Provider-agnostic — avoids Postgres-only `mode: insensitive`.)
        ...(state &&
          state !== 'all' && {
            state: { in: [state.toLowerCase(), state.toUpperCase()] },
          }),
      },
      orderBy: { updatedAt: 'desc' },
    });
  })

  // Get Issue details
  .get('/issues/:id', async (context) => {
    const { params } = context;
    const { id } = params as { id: string };
    return await prisma.gitHubIssue.findUnique({
      where: { id: parseId(id, 'issue ID') },
      include: { integration: true },
    });
  })

  // Post Issue comment
  .post(
    '/issues/:id/comments',
    async (context) => {
      const { id } = context.params as { id: string };
      const { body: commentBody } = context.body as { body: string };

      const issue = await resolveIssueOrThrow(id);

      const repo = makeOwnerRepoString(
        issue.integration.ownerName,
        issue.integration.repositoryName,
      );
      return await githubService.addIssueComment(repo, issue.issueNumber, commentBody);
    },
    {
      params: t.Object({ id: t.String() }),
      body: t.Object(
        { body: t.String({ minLength: 1, maxLength: 10000 }) },
        { additionalProperties: false },
      ),
    },
  )

  // Create Task from Issue
  .post(
    '/issues/:id/create-task',
    async (context) => {
      const { id } = context.params as { id: string };
      const { projectId, themeId, priority } = context.body as {
        projectId?: number;
        themeId?: number;
        priority?: string;
      };

      const issue = await resolveIssueOrThrow(id);

      const task = await prisma.task.create({
        data: await withThemeGoal(prisma, {
          title: `[GitHub] ${issue.title}`,
          description: issue.body || '',
          priority: priority || 'medium',
          githubIssueId: issue.id,
          ...(projectId && { projectId }),
          ...(themeId && { themeId }),
        }),
      });

      // Link Issue and Task
      await prisma.gitHubIssue.update({
        where: { id: parseId(id, 'issue ID') },
        data: { linkedTaskId: task.id },
      });

      return task;
    },
    {
      params: t.Object({ id: t.String() }),
      body: githubSchemas.linkTask,
    },
  )

  // Import a synced Issue into the concern backlog
  .post('/issues/:id/create-concern', async (context) => {
    const { id } = context.params as { id: string };
    const result = await importIssueAsConcern(parseId(id, 'issue ID'));
    if (!result.success) {
      context.set.status = result.status;
      return { error: result.error };
    }
    return { success: true, concernId: result.concernId };
  })

  // Publish a concern to GitHub as a new Issue
  .post(
    '/concerns/:id/publish',
    async (context) => {
      const { id } = context.params as { id: string };
      const { integrationId, labels } = (context.body ?? {}) as {
        integrationId?: number;
        labels?: string[];
      };
      // The concern's theme determines the target repo, so integrationId is
      // optional — resolve it from the theme. Only when that fails (no theme/repo
      // or no matching integration) do we ask the user to pick a repo.
      let targetIntegrationId = integrationId;
      if (!targetIntegrationId) {
        const resolved = await resolveConcernIntegration(parseId(id, 'concern ID'));
        targetIntegrationId = resolved?.id;
      }
      if (!targetIntegrationId) {
        context.set.status = 409;
        return {
          error: 'テーマから公開先リポジトリを特定できませんでした。公開先を選択してください。',
          code: 'NEEDS_INTEGRATION',
        };
      }
      const result = await publishConcernToIssue(
        parseId(id, 'concern ID'),
        targetIntegrationId,
        labels,
      );
      if (!result.success) {
        context.set.status = result.status;
        return { error: result.error };
      }
      return { success: true, issue: result.issue };
    },
    {
      params: t.Object({ id: t.String() }),
      body: t.Optional(
        t.Object(
          {
            integrationId: t.Optional(t.Number()),
            labels: t.Optional(t.Array(t.String(), { maxItems: 50 })),
          },
          { additionalProperties: false },
        ),
      ),
    },
  );
