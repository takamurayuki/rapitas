/// WorkflowFilesController（タスク ID × 種別ごとの取得状態）のテスト。
///
/// タブを素早く切り替えたときに、古い応答が別のタブや新しい応答を上書きしないことを確かめる。
library;

import 'package:flutter_test/flutter_test.dart';
import 'package:rapitas_mobile/models/workflow_file.dart';
import 'package:rapitas_mobile/providers/workflow_files_provider.dart';
import 'package:rapitas_mobile/services/workflow_file_service.dart';

import '../support/workflow_file_fakes.dart';

WorkflowFileSnapshot _snap(String content) =>
    WorkflowFileSnapshot(exists: true, content: content, lastModified: DateTime.utc(2026, 12, 26));

void main() {
  late ControlledWorkflowFileService service;
  late WorkflowFilesController controller;

  setUp(() {
    service = ControlledWorkflowFileService();
    controller = WorkflowFilesController(service, '7');
  });

  tearDown(() => controller.dispose());

  test('初期タブは調査で、開いた時点で調査だけを読む', () {
    expect(controller.state.selected, WorkflowFileType.research);
    expect(service.calls.map((c) => (c.taskId, c.type)), [('7', WorkflowFileType.research)]);
    expect(controller.state.current.loading, isTrue);
  });

  test('タブを開くたびにそのタブだけを読み直す', () async {
    service.last(WorkflowFileType.research).complete(_snap('調査'));
    await pumpEventQueue();
    controller.select(WorkflowFileType.plan);
    controller.select(WorkflowFileType.research);
    expect(service.calls.map((c) => c.type), [
      WorkflowFileType.research,
      WorkflowFileType.plan,
      WorkflowFileType.research,
    ]);
    // 読み直し中も前の本文は残す（表示が一瞬空にならない）
    expect(controller.state.current.loading, isTrue);
    expect(controller.state.current.snapshot?.content, '調査');
  });

  test('選択中のタブを押し直しても読まない（更新は更新ボタンで）', () {
    controller.select(WorkflowFileType.research);
    expect(service.calls, hasLength(1));
  });

  test('遅れて届いた別タブの応答は、選択中のタブの表示を上書きしない', () async {
    controller.select(WorkflowFileType.plan);
    controller.select(WorkflowFileType.verify);
    // 計画の応答が検証より後に届く
    service.last(WorkflowFileType.verify).complete(_snap('検証の本文'));
    await pumpEventQueue();
    service.last(WorkflowFileType.plan).complete(_snap('計画の本文'));
    await pumpEventQueue();

    expect(controller.state.selected, WorkflowFileType.verify);
    expect(controller.state.current.snapshot?.content, '検証の本文');
    // 計画の応答は計画の枠にだけ入る
    expect(controller.state.loadOf(WorkflowFileType.plan).snapshot?.content, '計画の本文');
  });

  test('同じタブの古い応答は新しい応答を上書きしない', () async {
    controller.refresh();
    final first = service.calls[0].done;
    final second = service.calls[1].done;
    second.complete(_snap('新しい'));
    await pumpEventQueue();
    first.complete(_snap('古い'));
    await pumpEventQueue();
    expect(controller.state.current.snapshot?.content, '新しい');
    expect(controller.state.current.loading, isFalse);
  });

  test('更新は選択中のタブだけを読む', () async {
    controller.select(WorkflowFileType.report);
    controller.refresh();
    expect(service.calls.map((c) => c.type), [
      WorkflowFileType.research,
      WorkflowFileType.report,
      WorkflowFileType.report,
    ]);
  });

  test('失敗は失敗として残り、前の本文を成功に見せない', () async {
    service.last(WorkflowFileType.research).complete(_snap('前の本文'));
    await pumpEventQueue();
    controller.refresh();
    service.last(WorkflowFileType.research)
        .completeError(const WorkflowFileReadFailure(WorkflowFileFailureKind.other));
    await pumpEventQueue();
    final load = controller.state.current;
    expect(load.loading, isFalse);
    expect(load.failure?.kind, WorkflowFileFailureKind.other);
    expect(load.snapshot, isNull);
  });

  test('想定外の例外も失敗として扱う', () async {
    service.last(WorkflowFileType.research).completeError(StateError('x'));
    await pumpEventQueue();
    expect(controller.state.current.failure?.kind, WorkflowFileFailureKind.other);
  });

  test('破棄後に届いた応答で落ちない', () async {
    final pending = service.last(WorkflowFileType.research);
    controller.dispose();
    pending.complete(_snap('遅い'));
    await pumpEventQueue();
    // tearDown の dispose を二重にしないよう作り直す
    controller = WorkflowFilesController(service, '7');
  });
}
