/**
 * prompt-evolution-worker テスト
 *
 * pending候補からの提案生成(status→proposed)と、承認/却下(承認時は同ロールの
 * 旧承認をsuperseded化)を検証する。承認済み追記の取得は
 * prompt-evolution-worker.addendum.test.ts。
 * Own file — mock.module is process-global.
 */
import { describe, test, expect, beforeEach } from 'bun:test';
import {
  ai,
  db,
  pendingRow,
  resetSupport,
  sendAIMessage,
  type EvoRow,
} from './prompt-evolution-worker.test-support';

const { generateProposalsForPending, getApprovedRoleAddendum, reviewProposal, listProposals } =
  await import('./prompt-evolution-worker');

beforeEach(resetSupport);

describe('generateProposalsForPending', () => {
  test('pending候補がLLM生成の追記付きでproposedになる', async () => {
    db.rows = [pendingRow(1, 'implementer')];
    const n = await generateProposalsForPending();
    expect(n).toBe(1);
    expect(db.rows[0].status).toBe('proposed');
    expect(db.rows[0].afterPrompt).toContain('lint');
    expect(db.rows[0].category).toBe('implementer');
  });

  test('LLM失敗時は候補をpendingのまま残す(次回再試行)', async () => {
    db.rows = [pendingRow(2, 'planner')];
    sendAIMessage.mockRejectedValueOnce(new Error('LLM down'));
    const n = await generateProposalsForPending();
    expect(n).toBe(0);
    expect(db.rows[0].status).toBe('pending');
  });

  test('limitで処理件数が制限される', async () => {
    db.rows = [pendingRow(1, 'a'), pendingRow(2, 'b'), pendingRow(3, 'c')];
    const n = await generateProposalsForPending(2);
    expect(n).toBe(2);
    expect(db.rows.filter((r) => r.status === 'proposed')).toHaveLength(2);
  });
});

describe('generateProposalsForPending 品質ゲート', () => {
  test('コードフェンスだけの生成結果はproposedに昇格しない', async () => {
    db.rows = [pendingRow(10, 'implementer')];
    ai.response = '```\n\n```';
    const n = await generateProposalsForPending();
    expect(n).toBe(0);
    expect(db.rows[0].status).toBe('pending');
    expect(db.rows[0].afterPrompt).toBe('');
  });

  test('指示ファイルを要求する生成結果もproposedに昇格しない', async () => {
    db.rows = [pendingRow(11, 'verifier')];
    ai.response = '- 判定基準を明記した指示ファイルを提供してください。';
    expect(await generateProposalsForPending()).toBe(0);
    expect(db.rows[0].status).toBe('pending');
  });

  test('不合格1〜2回目はpendingのままqualityRetriesが増える', async () => {
    db.rows = [pendingRow(12, 'planner')];
    ai.response = '- どこを直せばよいですか？';

    await generateProposalsForPending();
    expect(db.rows[0].status).toBe('pending');
    expect(JSON.parse(db.rows[0].evidenceJson ?? '{}').qualityRetries).toBe(1);

    await generateProposalsForPending();
    expect(db.rows[0].status).toBe('pending');
    expect(JSON.parse(db.rows[0].evidenceJson ?? '{}').qualityRetries).toBe(2);
  });

  test('3回目の不合格でrejectedに確定し理由が記録される', async () => {
    db.rows = [pendingRow(13, 'planner')];
    ai.response = '- どこを直せばよいですか？';

    await generateProposalsForPending();
    await generateProposalsForPending();
    await generateProposalsForPending();

    expect(db.rows[0].status).toBe('rejected');
    const evidence = JSON.parse(db.rows[0].evidenceJson ?? '{}');
    expect(evidence.qualityRetries).toBe(3);
    expect(evidence.rejectionReason).toBe('question_only');
  });

  test('再試行で正常な追記が生成されればproposedに昇格する', async () => {
    db.rows = [pendingRow(14, 'implementer')];
    ai.response = '```\n```';
    await generateProposalsForPending();
    expect(db.rows[0].status).toBe('pending');

    ai.response = '- 提出前にlintを実行する';
    expect(await generateProposalsForPending()).toBe(1);
    expect(db.rows[0].status).toBe('proposed');
  });
});

describe('reviewProposal', () => {
  test('承認でapprovedになり、同ロールの旧承認はsupersededになる', async () => {
    db.rows = [
      { ...pendingRow(1, 'implementer'), status: 'approved', afterPrompt: '古い追記' },
      { ...pendingRow(2, 'implementer'), status: 'proposed', afterPrompt: '新しい追記' },
    ];
    const ok = await reviewProposal(2, true);
    expect(ok).toBe(true);
    expect(db.rows[0].status).toBe('superseded');
    expect(db.rows[1].status).toBe('approved');
    // approvedAt anchors the settlement window (prompt-evolution-settle.ts).
    expect(JSON.parse(db.rows[1].evidenceJson ?? '{}').approvedAt).toBeString();
  });

  test('却下でrejectedになる', async () => {
    db.rows = [{ ...pendingRow(3, 'verifier'), status: 'proposed' }];
    expect(await reviewProposal(3, false)).toBe(true);
    expect(db.rows[0].status).toBe('rejected');
  });

  test('proposed以外の行はレビューできない', async () => {
    db.rows = [{ ...pendingRow(4, 'verifier'), status: 'approved' }];
    expect(await reviewProposal(4, true)).toBe(false);
  });
});

describe('listProposals', () => {
  test('proposedのみを返す', async () => {
    db.rows = [
      { ...pendingRow(1, 'a'), status: 'proposed' },
      { ...pendingRow(2, 'b'), status: 'pending' },
    ];
    const list = await listProposals();
    expect(list).toHaveLength(1);
  });

  test('観点の候補(viewpoint_proposed)も承認待ちに出る', async () => {
    db.rows = [
      { ...pendingRow(1, 'a'), status: 'viewpoint_proposed' },
      { ...pendingRow(2, 'b'), status: 'viewpoint_approved' },
    ];
    expect((await listProposals()).map((p) => p.id)).toEqual([1]);
  });
});

describe('観点の候補の承認', () => {
  const viewpoint = (id: number, status: string): EvoRow => ({
    ...pendingRow(id, 'x'),
    basePromptKey: 'review_viewpoint_query_failure',
    afterPrompt: '観点の文',
    status,
  });

  test('承認でviewpoint_approvedになり旧承認はsuperseded、役割の追記は変わらない', async () => {
    db.rows = [
      viewpoint(1, 'viewpoint_approved'),
      viewpoint(2, 'viewpoint_proposed'),
      { ...pendingRow(3, 'implementer'), status: 'approved', afterPrompt: '役割の追記' },
    ];
    expect(await reviewProposal(2, true)).toBe(true);
    expect(db.rows.map((r) => r.status)).toEqual(['superseded', 'viewpoint_approved', 'approved']);
    expect(await getApprovedRoleAddendum('implementer')).toBe('役割の追記');
  });

  test('却下でrejected、承認済みの行は再レビューできない', async () => {
    db.rows = [viewpoint(1, 'viewpoint_proposed')];
    expect(await reviewProposal(1, false)).toBe(true);
    expect(db.rows[0]!.status).toBe('rejected');
    db.rows = [viewpoint(2, 'viewpoint_approved')];
    expect(await reviewProposal(2, true)).toBe(false);
  });

  test('観点の候補は追記の自動生成の対象にならない', async () => {
    db.rows = [viewpoint(1, 'viewpoint_proposed')];
    expect(await generateProposalsForPending()).toBe(0);
    expect(sendAIMessage).not.toHaveBeenCalled();
  });
});
