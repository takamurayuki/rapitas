/// 実行フローの記録の画面（/tasks/:id/workflow-files）で、別タスクの同じルートへ移ったときのテスト。
///
/// go_router の pageKey はパスのパターン単位なので、ID だけ違う場所へ go すると画面の State が再利用される。
/// そのとき前のタスクで選んでいたタブが残り、新しいタスクの本文（調査）とずれないことを確かめる。
library;

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rapitas_mobile/config/routes.dart';
import 'package:rapitas_mobile/models/workflow_file.dart';
import 'package:rapitas_mobile/providers/workflow_files_provider.dart';
import 'package:rapitas_mobile/screens/workflow_files/workflow_files_screen.dart';
import 'package:rapitas_mobile/services/voice_route_tracker.dart';
import 'package:rapitas_mobile/services/workflow_file_service.dart';

/// タスク ID と種別ごとに本文を返す読み取りサービス
class _PerTaskService implements WorkflowFileService {
  final List<({String taskId, WorkflowFileType type})> reads = [];

  @override
  Future<WorkflowFileSnapshot> read(String taskId, WorkflowFileType type) async {
    reads.add((taskId: taskId, type: type));
    final content = 'タスク$taskId の${type.label}本文';
    return WorkflowFileSnapshot(
        exists: true, content: content, lastModified: DateTime(2026, 12, 26, 10, 30), size: content.length);
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

Finder _rich(String text) => find.textContaining(text, findRichText: true);

int _selectedTab(WidgetTester tester) => tester.widget<TabBar>(find.byType(TabBar)).controller!.index;

void main() {
  testWidgets('別タスクの同じルートへ移ると、タブは調査に戻り本文も新しいタスクの調査になる', (tester) async {
    final service = _PerTaskService();
    final router = AppRoutes.createRouter(tracker: VoiceRouteTracker(), initialLocation: '/tasks/7/workflow-files');
    addTearDown(router.dispose);
    await tester.pumpWidget(ProviderScope(
      overrides: [workflowFileServiceProvider.overrideWithValue(service)],
      child: MaterialApp.router(routerConfig: router),
    ));
    await tester.pumpAndSettle();

    await tester.tap(find.text('計画'));
    await tester.pumpAndSettle();
    expect(_selectedTab(tester), WorkflowFileType.plan.index);
    expect(_rich('タスク7 の計画本文'), findsOneWidget);
    final before = tester.state(find.byType(WorkflowFilesScreen));

    // ディープリンクと同じく go で移る（push ではなく、同じページの State が引き継がれる経路）
    router.go('/tasks/8/workflow-files');
    await tester.pumpAndSettle();

    // 前提：State が再利用されている（作り直されていればこのテストは指摘の経路を通らない）
    expect(tester.state(find.byType(WorkflowFilesScreen)), same(before));
    expect(_selectedTab(tester), WorkflowFileType.research.index);
    expect(_rich('タスク8 の調査本文'), findsOneWidget);
    expect(_rich('計画本文'), findsNothing);
    expect(service.reads.last, (taskId: '8', type: WorkflowFileType.research));

    // 移った後もタブ操作は新しいタスクに効く
    await tester.tap(find.text('検証'));
    await tester.pumpAndSettle();
    expect(_selectedTab(tester), WorkflowFileType.verify.index);
    expect(_rich('タスク8 の検証本文'), findsOneWidget);
  });
}
