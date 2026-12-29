/// 実行フローの記録（入口・5タブ・空・失敗・大きな本文）のキャプチャを、ダミーデータで書き出す
/// （390pt 幅、実フォント Noto CJK / MaterialIcons）。
///
/// WORKFLOW_FILES_SCREENSHOT_DIR を付けたときだけ走る（CI では付けないのでスキップ）。
library;

import 'dart:io';
import 'dart:ui' as ui;

import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rapitas_mobile/config/theme.dart';
import 'package:rapitas_mobile/models/task.dart';
import 'package:rapitas_mobile/models/workflow_file.dart';
import 'package:rapitas_mobile/providers/note_provider.dart';
import 'package:rapitas_mobile/providers/task_provider.dart';
import 'package:rapitas_mobile/providers/workflow_files_provider.dart';
import 'package:rapitas_mobile/screens/task_detail/task_detail_screen.dart';
import 'package:rapitas_mobile/screens/workflow_files/workflow_files_screen.dart';
import 'package:rapitas_mobile/services/workflow_file_service.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../support/workflow_file_fakes.dart';

final _modified = DateTime(2026, 12, 26, 10, 30);

WorkflowFileSnapshot _file(String content) =>
    WorkflowFileSnapshot(exists: true, content: content, lastModified: _modified, size: content.length);

// すべてダミーの本文（実在のタスクの記録ではない）
final _dummy = <WorkflowFileType, Object>{
  WorkflowFileType.research: _file('# 調査（ダミー）\n\n## 現状\n- 設定画面は **3 画面** に分かれている\n- `settings_screen.dart` が 400 行を超える\n\n'
      '## 関係するファイル\n| ファイル | 役割 |\n|---|---|\n| settings_screen.dart | 画面の土台 |\n| connection_section.dart | 接続の欄 |\n\n'
      '![画面の構成図](https://example.com/dummy.png)\n\n> 画像は読み込まず、代替テキストだけを出す。'),
  WorkflowFileType.question: _file('# 質問（ダミー）\n\n設定の保存先はどちらにしますか？\n\n1. shared_preferences\n2. secure_storage'),
  WorkflowFileType.plan: _file('# 計画（ダミー）\n\n## 手順\n- [x] 画面を2つに分ける\n- [ ] テストを先に書く\n- [ ] 文言をそろえる\n\n'
      '```dart\nfinal limit = 300;\n```'),
  WorkflowFileType.report: _file('# 報告（ダミー）\n\n変更は3ファイル。テストはすべて通過。\n\n'
      '<!-- repair-feedback:start -->\n修復担当への指示（画面には出ない）\n<!-- repair-feedback:end -->\n'),
  WorkflowFileType.verify: _file('# 検証（ダミー）\n\n| 項目 | 結果 |\n|---|---|\n| flutter analyze | 問題なし |\n| flutter test | 通過 |'),
};

void main() {
  final dir = Platform.environment['WORKFLOW_FILES_SCREENSHOT_DIR'];

  testWidgets('writes dummy-data captures of the workflow files screen', (tester) async {
    await _loadRealFonts();
    tester.view.physicalSize = const Size(1170, 2532); // iPhone 幅 390pt × 3
    tester.view.devicePixelRatio = 3;
    addTearDown(tester.view.reset);

    for (final theme in {'light': AppTheme.lightTheme, 'dark': AppTheme.darkTheme}.entries) {
      final t = theme.value;
      final suffix = theme.key;

      // 1. 入口（タスク詳細）
      await _detail(tester, t);
      await tester.scrollUntilVisible(find.byKey(const ValueKey('task-detail-workflow-files')), 200,
          scrollable: find.byType(Scrollable).first);
      await tester.pumpAndSettle();
      await _save(tester, '$dir/dummy_wf_1_entry_$suffix.png');

      // 2〜6. 5タブ
      await _screen(tester, t, _dummy);
      for (final type in WorkflowFileType.values) {
        await tester.tap(find.text(type.label));
        await tester.pumpAndSettle();
        await _save(tester, '$dir/dummy_wf_${2 + type.index}_${type.apiName}_$suffix.png');
      }

      // 7. 空（計画が無い）
      await _screen(tester, t, {WorkflowFileType.plan: const WorkflowFileSnapshot.missing()});
      await tester.tap(find.text('計画'));
      await tester.pumpAndSettle();
      await _save(tester, '$dir/dummy_wf_7_empty_$suffix.png');

      // 8. 大きな本文（300,000 文字級）
      final big = List.generate(12000, (i) => '| 行 ${i.toString().padLeft(5, '0')} | ダミーの長い記録 `x` |').join('\n');
      await _screen(tester, t, {WorkflowFileType.report: _file(big)});
      await tester.tap(find.text('報告'));
      await tester.pumpAndSettle();
      await _save(tester, '$dir/dummy_wf_8_large_$suffix.png');

      // 9. 失敗（接続できない）・10. タスクが無い
      await _screen(tester, t, {
        WorkflowFileType.research:
            WorkflowFileReadFailure(WorkflowFileFailureKind.other, cause: connectionError()),
      });
      await _save(tester, '$dir/dummy_wf_9_failed_$suffix.png');
      await _screen(tester, t, {
        WorkflowFileType.research: const WorkflowFileReadFailure(WorkflowFileFailureKind.taskNotFound),
      });
      await _save(tester, '$dir/dummy_wf_10_not_found_$suffix.png');
    }
  }, skip: dir == null);
}

final _boundary = GlobalKey();

Future<void> _detail(WidgetTester tester, ThemeData theme) async {
  SharedPreferences.setMockInitialValues({});
  final task = Task(
    id: '7',
    title: '設定画面を分ける（ダミー）',
    description: 'ダミーのタスクです。',
    status: 'in-progress',
    priority: 'medium',
    createdAt: DateTime(2026, 12, 1),
    updatedAt: DateTime(2026, 12, 1),
    workflowStatus: 'in_progress',
  );
  // NOTE: GlobalKey の境界は ProviderScope の外に置く。内側だと前のショットの画面の状態（選択中のタブ）が引き継がれる
  await tester.pumpWidget(RepaintBoundary(
    key: _boundary,
    child: ProviderScope(
      key: UniqueKey(),
      overrides: [
        taskDetailProvider.overrideWith((ref, id) async => task),
        taskNotesProvider.overrideWith((ref, id) async => const []),
      ],
      child: MaterialApp(debugShowCheckedModeBanner: false, theme: theme, home: const TaskDetailScreen(taskId: '7')),
    ),
  ));
  await tester.pumpAndSettle();
}

Future<void> _screen(WidgetTester tester, ThemeData theme, Map<WorkflowFileType, Object> replies) async {
  await tester.pumpWidget(RepaintBoundary(
    key: _boundary,
    child: ProviderScope(
      key: UniqueKey(),
      overrides: [workflowFileServiceProvider.overrideWithValue(StubWorkflowFileService(replies))],
      child: MaterialApp(
          debugShowCheckedModeBanner: false, theme: theme, home: const WorkflowFilesScreen(taskId: '7')),
    ),
  ));
  await tester.pumpAndSettle();
}

Future<void> _save(WidgetTester tester, String path) async {
  final boundary = tester.renderObject<RenderRepaintBoundary>(find.byKey(_boundary));
  await tester.runAsync(() async {
    final image = await boundary.toImage(pixelRatio: 1);
    final bytes = await image.toByteData(format: ui.ImageByteFormat.png);
    final file = File(path);
    file.parent.createSync(recursive: true);
    file.writeAsBytesSync(bytes!.buffer.asUint8List());
  });
}

/// テスト用フォントを実フォントに差し替え、PNG の文字を読めるようにする
Future<void> _loadRealFonts() async {
  final flutterRoot = Platform.environment['FLUTTER_ROOT'] ?? '';
  final fonts = <String, List<String>>{
    'Roboto': [
      '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
      '/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc',
    ],
    'monospace': ['/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc'],
    'MaterialIcons': ['$flutterRoot/bin/cache/artifacts/material_fonts/MaterialIcons-Regular.otf'],
  };
  for (final entry in fonts.entries) {
    final loader = FontLoader(entry.key);
    for (final path in entry.value) {
      final file = File(path);
      if (!file.existsSync()) continue;
      loader.addFont(Future.value(ByteData.sublistView(file.readAsBytesSync())));
    }
    await loader.load();
  }
}
