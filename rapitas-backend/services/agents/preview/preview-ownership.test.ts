/**
 * preview-ownership.test
 *
 * Who started a live preview, and which previews the end of an agent phase may
 * stop. Drives the real session store with fake dev-server/browser handles.
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';
import * as realFs from 'fs';

mock.module('../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, error: () => {}, warn: () => {}, debug: () => {} }),
}));
let findExecution = async (): Promise<unknown> => ({ session: { config: { taskId: 70 } } });
mock.module('../../../config/database', () => ({
  ensureDatabaseConnection: () => Promise.resolve(),
  prisma: {
    task: { findUnique: () => Promise.resolve(null) },
    agentExecution: { findUnique: () => findExecution() },
  },
}));
mock.module('../../communication/realtime-service', () => ({
  realtimeService: { broadcastMulti: () => {} },
}));
let resolveWorktree = async (): Promise<unknown> => ({ worktreePath: '/repo' });
mock.module('../agent-session-resolver', () => ({
  resolveLatestSessionWorktree: () => resolveWorktree(),
}));
mock.module('fs', () => ({ ...realFs, existsSync: () => true }));
mock.module('../verification/runtime-smoke/runtime-config', () => ({
  resolveRuntimeConfig: () => Promise.resolve({ config: {} }),
}));
mock.module('../verification/runtime-smoke/worktree-server-registry', () => ({
  acquireRuntimeServer: async () => ({
    ok: true,
    port: 1,
    baseUrl: 'http://localhost:1',
    lease: {},
    logs: [],
  }),
  releaseRuntimeServer: () => {},
}));
mock.module('../verification/runtime-smoke/playwright-worker-client', () => ({
  spawnPlaywrightWorker: () => ({
    launch: async () => ({ channel: 'fake' }),
    openAndNavigate: async () => ({ ok: true }),
    close: async () => {},
  }),
}));

const { startPreview, stopPreview, sessions } = await import('./preview-session-manager');
const {
  beginPreviewGeneration,
  currentPreviewGeneration,
  stopAgentPreview,
  captureAgentPreviewStop,
  beginPreviewGenerationForExecution,
} = await import('./preview-ownership');
const { handleOrchestratorEvent } = await import('../agent-worker/event-bridge');

const agent = { startedBy: 'agent' as const };
const human = { startedBy: 'human' as const };

beforeEach(async () => {
  resolveWorktree = async () => ({ worktreePath: '/repo' });
  findExecution = async () => ({ session: { config: { taskId: 70 } } });
  for (const taskId of [...sessions.keys()]) await stopPreview(taskId);
});

describe('startPreview owner record', () => {
  it('起動要求の世代を記録する', async () => {
    const generation = beginPreviewGeneration(1);
    await startPreview(1, agent);
    expect(sessions.get(1)?.owner).toEqual({ startedBy: 'agent', generation });
  });

  it('省略時は人の起動', async () => {
    await startPreview(1);
    expect(sessions.get(1)?.owner).toEqual({ startedBy: 'human' });
  });
});

describe('stopAgentPreview', () => {
  it('プレビューがなければ何もしない', async () => {
    await expect(stopAgentPreview(2, 5)).resolves.toBeUndefined();
  });

  it('自分で止めた後の終了は何もしない', async () => {
    const generation = beginPreviewGeneration(3);
    await startPreview(3, agent);
    await stopPreview(3);
    await expect(stopAgentPreview(3, generation)).resolves.toBeUndefined();
    expect(sessions.has(3)).toBe(false);
  });

  it('エージェントの分はフェーズの終わりに止まる', async () => {
    const generation = beginPreviewGeneration(4);
    await startPreview(4, agent);
    await stopAgentPreview(4, generation);
    expect(sessions.has(4)).toBe(false);
  });

  it('人の分は止めない', async () => {
    const generation = beginPreviewGeneration(5);
    await startPreview(5, human);
    await stopAgentPreview(5, generation);
    expect(sessions.has(5)).toBe(true);
  });

  it('人が後から起動した分は止めない', async () => {
    const generation = beginPreviewGeneration(6);
    await startPreview(6, agent);
    await startPreview(6, human);
    await stopAgentPreview(6, generation);
    expect(sessions.has(6)).toBe(true);
  });

  it('同じ世代は止める', async () => {
    expect(currentPreviewGeneration(7)).toBe(0);
    await startPreview(7, agent);
    await stopAgentPreview(7, 0);
    expect(sessions.has(7)).toBe(false);
  });

  it('古い世代の終了は新しい分を残す', async () => {
    const old = beginPreviewGeneration(8);
    beginPreviewGeneration(8);
    await startPreview(8, agent);
    await stopAgentPreview(8, old);
    expect(sessions.has(8)).toBe(true);
  });

  it('停止待ち中のフェーズ終了で起動を取り消す', async () => {
    const generation = beginPreviewGeneration(9);
    const starting = startPreview(9, agent);
    // Twice on purpose: a double stop must stay harmless.
    await Promise.all([stopAgentPreview(9, generation), stopAgentPreview(9, generation)]);
    expect((await starting).ok).toBe(false);
    expect(sessions.has(9)).toBe(false);
  });

  it('起動中のフェーズ終了で取り消す', async () => {
    let release: () => void = () => {};
    resolveWorktree = () =>
      new Promise((resolve) => {
        release = () => resolve({ worktreePath: '/repo' });
      });
    const generation = beginPreviewGeneration(10);
    const starting = startPreview(10, agent);
    await new Promise((r) => setTimeout(r, 10));
    await stopAgentPreview(10, generation);
    release();
    expect((await starting).ok).toBe(false);
    expect(sessions.has(10)).toBe(false);
  });

  // The old stop is still closing its browser when a newer start arrives.
  it.each([
    ['human', 15],
    ['agent', 16],
  ] as const)('旧ブラウザの終了待ち中に始まった %s の起動は取り消さない', async (who, taskId) => {
    const old = beginPreviewGeneration(taskId);
    await startPreview(taskId, agent);
    let finishClose: () => void = () => {};
    sessions.get(taskId)!.worker.close = () =>
      new Promise<void>((resolve) => {
        finishClose = resolve;
      });
    let release: () => void = () => {};
    resolveWorktree = () =>
      new Promise((resolve) => {
        release = () => resolve({ worktreePath: '/repo' });
      });

    const stopping = stopAgentPreview(taskId, old);
    beginPreviewGeneration(taskId);
    const starting = startPreview(taskId, { startedBy: who });
    await new Promise((r) => setTimeout(r, 10));
    finishClose();
    await stopping;
    release();

    expect((await starting).ok).toBe(true);
    expect(sessions.get(taskId)?.owner?.startedBy).toBe(who);
  });

  it('起動失敗で記録が残らない', async () => {
    resolveWorktree = async () => {
      throw new Error('lookup failed');
    };
    await expect(startPreview(11, agent)).rejects.toThrow('lookup failed');
    const { getTrackedOwner } = await import('./preview-session-store');
    expect(getTrackedOwner(11)).toBeUndefined();
  });

  it('停止の失敗は投げない', async () => {
    await startPreview(12, agent);
    sessions.get(12)!.app.stop = () => {
      throw new Error('kill failed');
    };
    await expect(stopAgentPreview(12, 0)).resolves.toBeUndefined();
  });
});

describe('captureAgentPreviewStop', () => {
  it('強制停止中に始まった世代は残す', async () => {
    beginPreviewGeneration(13);
    const stop = captureAgentPreviewStop([13]);
    beginPreviewGeneration(13);
    await startPreview(13, agent);
    await stop();
    expect(sessions.has(13)).toBe(true);
  });
});

describe('beginPreviewGenerationForExecution', () => {
  it('実行からタスクを引いて世代を開始する', async () => {
    const before = currentPreviewGeneration(70);
    expect(await beginPreviewGenerationForExecution(1)).toEqual({
      taskId: 70,
      generation: before + 1,
    });
  });

  it('taskId を引けなければ null', async () => {
    findExecution = async () => null;
    expect(await beginPreviewGenerationForExecution(1)).toBeNull();
    findExecution = async () => {
      throw new Error('db down');
    };
    expect(await beginPreviewGenerationForExecution(1)).toBeNull();
  });
});

describe('worker continuation markers (handleOrchestratorEvent)', () => {
  const event = (data: Record<string, unknown>) =>
    handleOrchestratorEvent({
      executionId: 500,
      sessionId: 1,
      taskId: 14,
      eventType: 'execution_output',
      data: { output: '', isError: false, ...data },
    });

  it('worker の終了印で停止する', async () => {
    event({ questionTimeoutTriggered: true });
    await startPreview(14, agent);
    event({ questionTimeoutFinished: true });
    await new Promise((r) => setTimeout(r, 10));
    expect(sessions.has(14)).toBe(false);
  });

  it('開始印のない終了印は何もしない', async () => {
    await startPreview(14, agent);
    event({ questionTimeoutFinished: true });
    await new Promise((r) => setTimeout(r, 10));
    expect(sessions.has(14)).toBe(true);
  });
});
