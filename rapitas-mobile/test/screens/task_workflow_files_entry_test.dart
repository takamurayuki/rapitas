/// タスク詳細の「実行フローの記録」への入口のテスト。
///
/// 入口は workflowStatus が null でないタスクだけに出し、押すと /tasks/:id/workflow-files を開く。
library;

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:go_router/go_router.dart';
import 'package:rapitas_mobile/config/routes.dart';
import 'package:rapitas_mobile/models/task.dart';
import 'package:rapitas_mobile/models/workflow_file.dart';
import 'package:rapitas_mobile/providers/note_provider.dart';
import 'package:rapitas_mobile/providers/task_provider.dart';
import 'package:rapitas_mobile/providers/workflow_files_provider.dart';
import 'package:rapitas_mobile/screens/task_detail/task_detail_screen.dart';
import 'package:rapitas_mobile/screens/workflow_files/workflow_files_screen.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../support/workflow_file_fakes.dart';

const _entry = ValueKey('task-detail-workflow-files');

Task _task(String? workflowStatus) => Task(
      id: '7',
      title: 'ワークフローのタスク',
      status: 'in-progress',
      createdAt: DateTime(2026, 12, 1),
      updatedAt: DateTime(2026, 12, 1),
      workflowStatus: workflowStatus,
    );

Future<StubWorkflowFileService> _pump(WidgetTester tester, Task task) async {
  SharedPreferences.setMockInitialValues({});
  tester.view.physicalSize = const Size(1170, 6000);
  tester.view.devicePixelRatio = 3;
  addTearDown(tester.view.reset);
  final service = StubWorkflowFileService({
    WorkflowFileType.research: const WorkflowFileSnapshot(exists: true, content: '# 調査メモ'),
  });
  final router = GoRouter(initialLocation: '/tasks/7', routes: [
    GoRoute(path: AppRoutes.taskWorkflowFiles,
        builder: (_, s) => WorkflowFilesScreen(taskId: s.pathParameters['id']!)),
    GoRoute(path: AppRoutes.taskDetail,
        builder: (_, s) => TaskDetailScreen(taskId: s.pathParameters['id']!)),
  ]);
  addTearDown(router.dispose);
  await tester.pumpWidget(ProviderScope(
    overrides: [
      taskDetailProvider.overrideWith((ref, id) async => task),
      taskNotesProvider.overrideWith((ref, id) async => const []),
      workflowFileServiceProvider.overrideWithValue(service),
    ],
    child: MaterialApp.router(routerConfig: router),
  ));
  await tester.pumpAndSettle();
  return service;
}

void main() {
  test('ルートは /tasks/:id/workflow-files で、ディープリンクの既知パスに入っている', () {
    expect(AppRoutes.taskWorkflowFiles, '/tasks/:id/workflow-files');
    expect(AppRoutes.isKnownPath('/tasks/7/workflow-files'), isTrue);
  });

  testWidgets('workflowStatus が null のタスクには入口を出さない', (tester) async {
    await _pump(tester, _task(null));
    expect(find.text('ワークフローのタスク'), findsOneWidget);
    expect(find.byKey(_entry), findsNothing);
  });

  testWidgets('workflowStatus があるタスクは入口を出し、押すと記録の画面を開く', (tester) async {
    final service = await _pump(tester, _task('research_done'));
    expect(find.byKey(_entry), findsOneWidget);
    expect(find.text('実行フローの記録'), findsOneWidget);

    await tester.tap(find.byKey(_entry));
    await tester.pumpAndSettle();
    expect(find.byType(WorkflowFilesScreen), findsOneWidget);
    expect(service.reads, [WorkflowFileType.research]);
  });
}
