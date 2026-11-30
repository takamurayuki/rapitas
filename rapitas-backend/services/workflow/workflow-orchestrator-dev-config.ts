import { prisma } from '../../config';

/** AgentSession の作成に必要な開発モード設定を取得し、未登録なら作成する。 */
export async function getOrCreateDevConfig(taskId: number) {
  let devConfig = await prisma.developerModeConfig.findUnique({ where: { taskId } });
  if (!devConfig) {
    devConfig = await prisma.developerModeConfig.create({
      data: { taskId, isEnabled: true },
    });
  }
  return devConfig;
}
