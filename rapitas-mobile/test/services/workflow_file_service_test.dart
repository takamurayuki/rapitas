/// WorkflowFileService（実行フローの記録の単一ファイル読み取り）のテスト。
///
/// exists / 本文 / 更新日時 / サイズを区別して返し、失敗を空に見せないことを確かめる。
library;

import 'package:flutter_test/flutter_test.dart';
import 'package:rapitas_mobile/models/workflow_file.dart';
import 'package:rapitas_mobile/services/workflow_file_service.dart';

import '../support/workflow_file_fakes.dart';

void main() {
  test('5種の並びと名前はデスクトップと同じ（調査／Q&A／計画／報告／検証）', () {
    expect(WorkflowFileType.values.map((t) => t.label), ['調査', 'Q&A', '計画', '報告', '検証']);
    expect(WorkflowFileType.values.map((t) => t.apiName),
        ['research', 'question', 'plan', 'report', 'verify']);
  });

  test('空文言は「〜の記録はまだありません」の中立な形', () {
    expect(WorkflowFileType.plan.emptyText, '計画の記録はまだありません');
    expect(WorkflowFileType.question.emptyText, 'Q&Aの記録はまだありません');
  });

  test('ある記録は本文・更新日時・サイズを返し、単一ファイル GET を使う', () async {
    final client = FakeReadClient((_) => {
          'type': 'research',
          'exists': true,
          'content': '# 調査\n本文',
          'lastModified': '2026-12-26T01:30:00.000Z',
          'size': 42,
        });
    final snap = await WorkflowFileService(client).read('7', WorkflowFileType.research);
    expect(client.paths, ['/workflow/tasks/7/files/research']);
    expect(snap.exists, isTrue);
    expect(snap.content, '# 調査\n本文');
    expect(snap.lastModified, DateTime.utc(2026, 12, 26, 1, 30));
    expect(snap.size, 42);
  });

  test('無い記録（200 で exists:false）は missing として返す', () async {
    final client = FakeReadClient((_) => {'type': 'plan', 'exists': false});
    final snap = await WorkflowFileService(client).read('7', WorkflowFileType.plan);
    expect(snap.exists, isFalse);
    expect(snap.content, '');
    expect(snap.lastModified, isNull);
  });

  test('404 はタスクが無い失敗', () async {
    final client = FakeReadClient((_) => httpError(404, body: {'error': 'Task not found'}));
    expect(
      () => WorkflowFileService(client).read('9', WorkflowFileType.plan),
      throwsA(isA<WorkflowFileReadFailure>()
          .having((f) => f.kind, 'kind', WorkflowFileFailureKind.taskNotFound)),
    );
  });

  test('401 / 403 は認証の失敗', () async {
    for (final status in [401, 403]) {
      final client = FakeReadClient((_) => httpError(status));
      await expectLater(
        WorkflowFileService(client).read('9', WorkflowFileType.plan),
        throwsA(isA<WorkflowFileReadFailure>()
            .having((f) => f.kind, 'kind', WorkflowFileFailureKind.unauthorized)),
      );
    }
  });

  test('接続できない・500 はその他の失敗（空に見せない）', () async {
    for (final error in [connectionError(), httpError(500)]) {
      final client = FakeReadClient((_) => error);
      await expectLater(
        WorkflowFileService(client).read('9', WorkflowFileType.plan),
        throwsA(isA<WorkflowFileReadFailure>()
            .having((f) => f.kind, 'kind', WorkflowFileFailureKind.other)
            .having((f) => f.cause, 'cause', same(error))),
      );
    }
  });

  test('形の崩れた応答は失敗として扱う（空や成功に見せない）', () async {
    for (final body in <Object?>[
      null,
      'html',
      {'type': 'plan'},
      {'exists': true, 'content': 3},
    ]) {
      final client = FakeReadClient((_) => body);
      await expectLater(
        WorkflowFileService(client).read('9', WorkflowFileType.plan),
        throwsA(isA<WorkflowFileReadFailure>()
            .having((f) => f.kind, 'kind', WorkflowFileFailureKind.other)),
        reason: '$body',
      );
    }
  });
}
