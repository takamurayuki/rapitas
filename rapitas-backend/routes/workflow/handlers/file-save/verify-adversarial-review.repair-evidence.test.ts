import { describe, expect, test } from 'bun:test';
import {
  state,
  now,
  grounded,
  openDb,
  review,
  repairRow,
  status,
  summarizeRepairCauses,
  buildReviewReplanContext,
  type Finding,
} from './verify-adversarial-review.repair-evidence.fixture';

describe('HTTP 保存経路の陪審差し戻し', () => {
  test('再キュー後に同じセッションで新しい実行が始まっても、棄却した実行だけ failed にする', async () => {
    const db = await openDb();
    const finding = 'null を返す経路で例外になる';
    state.reviewFindings = [grounded(finding)];
    state.onResume = async () => {
      await db.$executeRawUnsafe(
        "INSERT INTO AgentExecution (id, sessionId, status, startedAt, createdAt) VALUES (2,1,'running',?,?)",
        new Date(now.getTime() + 1_000),
        new Date(now.getTime() + 1_000),
      );
    };

    expect(await review(1)).toEqual({
      newStatus: 'plan_approved',
      verifyGateBlocked: true,
      staleVerifyRequest: false,
    });
    expect(await status(db)).toBe('plan_approved');
    const repairs = await db.workflowTransition.findMany({
      where: { taskId: 1, cause: 'verify_repair' },
    });
    expect(repairs).toHaveLength(1);
    expect(repairs[0]).toMatchObject({
      fromStatus: 'in_progress',
      toStatus: 'plan_approved',
      executionId: 1,
    });
    const { reason } = JSON.parse(repairs[0].metadata) as { reason: string };
    expect(reason).toContain(finding);
    const [oldExecution, newExecution] = await db.agentExecution.findMany({
      where: { sessionId: 1 },
      orderBy: { id: 'asc' },
      select: { id: true, status: true, errorMessage: true, completedAt: true },
    });
    expect(newExecution).toEqual({
      id: 2,
      status: 'running',
      errorMessage: null,
      completedAt: null,
    });
    expect(oldExecution).toEqual({
      id: 1,
      status: 'failed',
      errorMessage: reason,
      completedAt: expect.any(Date),
    });
  });

  test.each(['failed', 'canceling', 'cancelled'])(
    '再キュー境界で旧実行が %s になった場合は既存の状態とエラーを保持する',
    async (executionStatus) => {
      const db = await openDb();
      state.reviewFindings = [grounded('null を返す経路で例外になる')];
      state.onResume = async () => {
        await db.agentExecution.updateMany({
          where: { id: 1 },
          data: { status: executionStatus, errorMessage: '更新済み', completedAt: now },
        });
      };

      expect((await review(1)).newStatus).toBe('plan_approved');
      const execution = await db.agentExecution.findUnique({
        where: { id: 1 },
        select: { status: true, errorMessage: true, completedAt: true },
      });
      expect(execution).toEqual({
        status: executionStatus,
        errorMessage: '更新済み',
        completedAt: now,
      });
    },
  );

  test('項目1: 根拠つきの指摘が差し戻しと同じ行に残り、能力不足として数えられる', async () => {
    const db = await openDb();
    state.reviewFindings = [grounded('null を返す経路で例外になる')];
    await review();

    expect(await status(db)).toBe('plan_approved');
    const meta = await repairRow(db);
    expect(Array.isArray(meta.findings)).toBe(true);
    expect((meta.findings as Finding[])[0].summary).toBe('null を返す経路で例外になる');
    const summary = await summarizeRepairCauses(1);
    expect(summary.capability).toBe(1);
    expect(summary.unfounded).toBe(0);
  });

  test('項目1: 根拠の無い指摘だけなら、保存しても根拠不明のまま（格上げしない）', async () => {
    await openDb();
    state.reviewFindings = [
      { severity: 'major', summary: '品質が低い', gating: false, needsCheck: true },
    ];
    await review();
    const summary = await summarizeRepairCauses(1);
    expect(summary.capability).toBe(0);
    expect(summary.unfounded).toBe(1);
  });

  test('項目4: 根拠つきの指摘がすべて要件不備なら、planner（research_done）へ戻して再計画させる', async () => {
    const db = await openDb();
    state.reviewFindings = [grounded('受入基準3が計画と矛盾しており実装では満たせない')];
    await review();

    expect(await status(db)).toBe('research_done');
    const meta = await repairRow(db);
    expect(meta.route).toBe('replan');
    expect((meta.resumeReceipt as { workflowStatus: string }).workflowStatus).toBe('research_done');
    const summary = await summarizeRepairCauses(1);
    expect(summary.requirements).toBe(1);
    expect(summary.capability).toBe(0);
    const ctx = await buildReviewReplanContext(1, 'ja');
    expect(ctx).toContain('受入基準3が計画と矛盾しており実装では満たせない');
    // Once the planner saves a newer plan.md, the findings are not injected again.
    await db.$executeRawUnsafe(
      "UPDATE WorkflowFile SET updatedAt = ? WHERE taskId = 1 AND fileType = 'plan'",
      new Date(Date.now() + 60_000),
    );
    expect(await buildReviewReplanContext(1, 'ja')).toBe('');
  });

  test('項目4: 実装不具合が混じる差し戻しは、従来どおり implementer へ戻す', async () => {
    const db = await openDb();
    state.reviewFindings = [
      grounded('受入基準3が計画と矛盾しており実装では満たせない'),
      grounded('null を返す経路で例外になる'),
    ];
    await review();
    expect(await status(db)).toBe('plan_approved');
    expect((await repairRow(db)).route).toBe('implement');
    expect(await buildReviewReplanContext(1, 'ja')).toBe('');
  });

  test('項目4: plan の無い軽量タスクは planner が無いので implementer へ戻す（要件不備として記録）', async () => {
    const db = await openDb(false);
    state.reviewFindings = [grounded('受入基準3が計画と矛盾しており実装では満たせない')];
    await review();
    expect(await status(db)).toBe('research_done');
    const meta = await repairRow(db);
    expect(meta.route).toBe('implement');
    expect(meta.requestedRoute).toBe('replan');
    expect(await buildReviewReplanContext(1, 'ja')).toBe('');
  });
});
