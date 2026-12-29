/**
 * goal-study routes
 *
 * Mounts the learning result API on the real database. The rules live in
 * services/goals and the handlers in goal-study-router.ts.
 */
import { prisma } from '../../config/database';
import { createGoalStudyRouter, type StudyDb } from './goal-study-router';

// NOTE: The Prisma client is regenerated on the next server start after the
// GoalStudy models are added, so it is typed by the narrow slice the services
// use rather than by the (possibly stale) generated client type.
const goalStudyRoutes = createGoalStudyRouter(prisma as unknown as StudyDb);

export default goalStudyRoutes;
