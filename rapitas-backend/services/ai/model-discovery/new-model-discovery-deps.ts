/**
 * model-discovery/new-model-discovery-deps
 *
 * The real dependencies of the daily new-model discovery: the execution log,
 * the provider probes, the role configs and notifications. Not responsible for
 * any decision about what to switch (new-model-discovery.ts).
 */
import { appendModelOverrideHistory } from '../model-tier-table/model-overrides-history';
import type { DiscoveryDeps } from './new-model-discovery';

/**
 * Build the production dependencies. Modules are imported lazily so merely
 * loading the discovery does not open the database or start a probe.
 *
 * @returns Dependencies backed by Prisma, the probes and the notification service / 本物の依存
 */
export function createDefaultDeps(): DiscoveryDeps {
  return {
    loadExecutionModelIds: async (since) => {
      const { prisma } = await import('../../../config/database');
      // Filter on the column itself: a relation filter through `session` scans the whole table.
      const rows = await prisma.agentExecution.findMany({
        where: { createdAt: { gte: since }, modelName: { not: null } },
        select: { modelName: true },
        distinct: ['modelName'],
      });
      return rows.flatMap((r) => (r.modelName ? [r.modelName] : []));
    },
    probeModelIds: async () => {
      const { discoverModels } = await import('./index');
      return (await discoverModels()).models.map((m) => m.id);
    },
    rolesUsing: async (modelId) => {
      const { prisma } = await import('../../../config/database');
      const rows = await prisma.workflowRoleConfig.findMany({
        where: { modelId },
        select: { role: true },
      });
      return rows.map((r) => r.role);
    },
    currentRoleModel: async (role) => {
      const { prisma } = await import('../../../config/database');
      const row = await prisma.workflowRoleConfig.findFirst({
        where: { role },
        select: { modelId: true },
      });
      return row?.modelId ?? null;
    },
    rewriteRole: async (role, from, to) => {
      const { prisma } = await import('../../../config/database');
      // The old id is part of the condition: a role changed meanwhile matches 0 rows.
      const { count } = await prisma.workflowRoleConfig.updateMany({
        where: { role, modelId: from },
        data: { modelId: to },
      });
      return count;
    },
    appendHistory: (entry) => {
      appendModelOverrideHistory(entry);
    },
    hasNotice: async (link) => {
      const { prisma } = await import('../../../config/database');
      return (
        (await prisma.notification.findFirst({ where: { link }, select: { id: true } })) !== null
      );
    },
    notify: async (notice) => {
      const { createNotification } = await import('../../communication/notification-service');
      await createNotification({ type: 'system', ...notice });
    },
    now: () => new Date(),
  };
}
