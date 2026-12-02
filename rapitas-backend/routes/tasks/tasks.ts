/**
 * Tasks API Routes
 * Core task CRUD operations
 * Composes the sub-routers in core/; owns only the `/tasks` prefix and mount order.
 */
import { Elysia } from 'elysia';
import { taskMetaRoutes, taskQueryRoutes, taskMutationRoutes, taskMaintenanceRoutes } from './core';

// NOTE: The mount order is the route registration order; keep it.
export const tasksRoutes = new Elysia({ prefix: '/tasks' })
  .use(taskMetaRoutes)
  .use(taskQueryRoutes)
  .use(taskMutationRoutes)
  .use(taskMaintenanceRoutes);
