/// 実行フローの記録の画面（/tasks/:id/workflow-files）の画面テスト。
///
/// 5タブの固定表示・本文の表示・空と失敗の表示・大きな本文の切り替え・読み取り専用を確かめる。
library;

import 'package:flutter/material.dart';
import 'package:flutter_markdown_plus/flutter_markdown_plus.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rapitas_mobile/models/workflow_file.dart';
import 'package:rapitas_mobile/providers/workflow_files_provider.dart';
import 'package:rapitas_mobile/screens/workflow_files/workflow_files_screen.dart';
import 'package:rapitas_mobile/services/workflow_file_service.dart';

import '../support/workflow_file_fakes.dart';

WorkflowFileSnapshot _file(String content) => WorkflowFileSnapshot(
    exists: true, content: content, lastModified: DateTime(2026, 12, 26, 10, 30), size: content.length);

Future<StubWorkflowFileService> _pump(WidgetTester tester, Map<WorkflowFileType, Object> replies) async {
  final service = StubWorkflowFileService(replies);
  await tester.pumpWidget(ProviderScope(
    overrides: [workflowFileServiceProvider.overrideWithValue(service)],
    child: const MaterialApp(home: WorkflowFilesScreen(taskId: '7')),
  ));
  await tester.pumpAndSettle();
  return service;
}

Finder _rich(String text) => find.textContaining(text, findRichText: true);

void main() {
  testWidgets('5種のタブをデスクトップと同じ並びで固定表示し、初期タブは調査', (tester) async {
    final service = await _pump(tester, {WorkflowFileType.research: _file('# 調査の結果\n本文です')});
    final tabs = tester.widgetList<Tab>(find.byType(Tab)).map((t) => t.text).toList();
    expect(tabs, ['調査', 'Q&A', '計画', '報告', '検証']);
    expect(service.reads, [WorkflowFileType.research]);
    expect(find.byType(MarkdownBody), findsOneWidget);
    expect(_rich('調査の結果'), findsOneWidget);
    expect(find.text('最終更新 2026/12/26 10:30'), findsOneWidget);
  });

  testWidgets('タブを開くとその種別を読み、その本文だけを出す', (tester) async {
    final service = await _pump(tester, {
      WorkflowFileType.research: _file('調査の本文'),
      WorkflowFileType.plan: _file('計画の本文'),
    });
    await tester.tap(find.text('計画'));
    await tester.pumpAndSettle();
    expect(service.reads, [WorkflowFileType.research, WorkflowFileType.plan]);
    expect(_rich('計画の本文'), findsOneWidget);
    expect(_rich('調査の本文'), findsNothing);
  });

  testWidgets('更新ボタンは選択中のタブだけを読み直す', (tester) async {
    final service = await _pump(tester, {WorkflowFileType.verify: _file('検証')});
    await tester.tap(find.text('検証'));
    await tester.pumpAndSettle();
    await tester.tap(find.byTooltip('更新'));
    await tester.pumpAndSettle();
    expect(service.reads, [WorkflowFileType.research, WorkflowFileType.verify, WorkflowFileType.verify]);
  });

  group('空の表示（再読み込みつき）', () {
    for (final entry in {
      'exists:false': const WorkflowFileSnapshot.missing(),
      '空白だけ': _file('  \n\t\n'),
      '修復ブロックを外すと空': _file('<!-- repair-feedback:start -->\n指示\n<!-- repair-feedback:end -->\n'),
    }.entries) {
      testWidgets(entry.key, (tester) async {
        final service = await _pump(tester, {WorkflowFileType.plan: entry.value});
        await tester.tap(find.text('計画'));
        await tester.pumpAndSettle();
        expect(find.text('計画の記録はまだありません'), findsOneWidget);
        expect(find.byType(MarkdownBody), findsNothing);
        await tester.tap(find.widgetWithText(OutlinedButton, '再読み込み'));
        await tester.pumpAndSettle();
        expect(service.reads.where((t) => t == WorkflowFileType.plan), hasLength(2));
      });
    }
  });

  testWidgets('修復フィードバックのブロックは全種別で外して出す', (tester) async {
    await _pump(tester, {
      WorkflowFileType.research:
          _file('# 調査\n残す本文\n<!-- repair-feedback:start -->\n修復担当への指示\n<!-- repair-feedback:end -->\n'),
    });
    expect(_rich('残す本文'), findsOneWidget);
    expect(_rich('修復担当への指示'), findsNothing);
  });

  testWidgets('タスクが無い（404）は見つからない旨と再読み込み', (tester) async {
    final service = await _pump(tester, {
      WorkflowFileType.research: WorkflowFileReadFailure(WorkflowFileFailureKind.taskNotFound,
          cause: httpError(404)),
    });
    expect(find.text('タスクが見つかりませんでした'), findsOneWidget);
    await tester.tap(find.widgetWithText(OutlinedButton, '再読み込み'));
    await tester.pumpAndSettle();
    expect(service.reads, hasLength(2));
  });

  testWidgets('認証の失敗（401）は既存の接続エラーの案内（QR でつなぎ直す）と再試行', (tester) async {
    await _pump(tester, {
      WorkflowFileType.research:
          WorkflowFileReadFailure(WorkflowFileFailureKind.unauthorized, cause: httpError(401)),
    });
    expect(find.text('読み込めませんでした'), findsOneWidget);
    expect(find.textContaining('QRコードでつなぎ直してください'), findsOneWidget);
    expect(find.widgetWithText(FilledButton, '再試行'), findsOneWidget);
  });

  testWidgets('接続できないときは読み込めなかった旨と再試行（空に見せない）', (tester) async {
    final service = await _pump(tester, {
      WorkflowFileType.research:
          WorkflowFileReadFailure(WorkflowFileFailureKind.other, cause: connectionError()),
    });
    expect(find.text('読み込めませんでした'), findsOneWidget);
    expect(find.textContaining('デスクトップに届きません'), findsOneWidget);
    expect(find.text('調査の記録はまだありません'), findsNothing);
    await tester.tap(find.widgetWithText(FilledButton, '再試行'));
    await tester.pumpAndSettle();
    expect(service.reads, hasLength(2));
  });

  testWidgets('本文の画像は読み込まず代替テキストを出す', (tester) async {
    await _pump(tester, {WorkflowFileType.research: _file('図：\n\n![構成図](https://example.com/x.png)')});
    expect(find.byType(Image), findsNothing);
    expect(find.text('［画像：構成図］'), findsOneWidget);
  });

  testWidgets('読み取り専用：計画・Q&A タブにも判断や編集の操作を置かない', (tester) async {
    await _pump(tester, {
      WorkflowFileType.plan: _file('# 計画\n- 手順'),
      WorkflowFileType.question: _file('# 質問\nどちらにしますか'),
    });
    for (final tab in ['計画', 'Q&A']) {
      await tester.tap(find.text(tab));
      await tester.pumpAndSettle();
      expect(find.byType(FilledButton), findsNothing, reason: tab);
      expect(find.byType(ElevatedButton), findsNothing, reason: tab);
      expect(find.byType(OutlinedButton), findsNothing, reason: tab);
      expect(find.byType(TextField), findsNothing, reason: tab);
      expect(find.textContaining('判断'), findsNothing, reason: tab);
      expect(find.textContaining('承認'), findsNothing, reason: tab);
    }
  });

  group('大きな本文', () {
    testWidgets('300,000 文字級はプレーンテキスト表示に切り替え、固まらずに末尾まで読める', (tester) async {
      tester.view.physicalSize = const Size(1170, 2532);
      tester.view.devicePixelRatio = 3;
      addTearDown(tester.view.reset);
      final lines = List.generate(12000, (i) => '| 行 ${i.toString().padLeft(5, '0')} | **太字** `code` |');
      final body = '${lines.join('\n')}\n最後の行です';
      expect(body.length, greaterThan(300000));

      final watch = Stopwatch()..start();
      await _pump(tester, {WorkflowFileType.report: _file(body)});
      await tester.tap(find.text('報告'));
      await tester.pumpAndSettle();
      watch.stop();

      expect(find.byType(MarkdownBody), findsNothing);
      expect(find.textContaining('Markdown として表示せず'), findsOneWidget);
      // 記法はそのまま見える（Markdown として解釈していない）
      expect(find.textContaining('| 行 00000 | **太字** `code` |'), findsOneWidget);
      // 一覧は遅延描画（全文を一度に組み立てない）
      expect(find.byKey(const ValueKey('workflow-file-plain')), findsOneWidget);
      // ignore: avoid_print
      print('nav88: 300k plain-text switch took ${watch.elapsedMilliseconds} ms');
      expect(watch.elapsed, lessThan(const Duration(seconds: 5)));

      // 末尾まで飛ぶ（遅延描画なので、見積もりの最大位置が伸びるたびに飛び直す）
      final position = tester
          .state<ScrollableState>(find.descendant(
              of: find.byKey(const ValueKey('workflow-file-plain')), matching: find.byType(Scrollable)))
          .position;
      for (var i = 0; i < 20 && find.textContaining('最後の行です').evaluate().isEmpty; i++) {
        position.jumpTo(position.maxScrollExtent);
        await tester.pump();
      }
      expect(find.textContaining('最後の行です'), findsOneWidget);
    });

    testWidgets('閾値（50,000 文字）を少し超える本文もプレーン表示にする', (tester) async {
      await _pump(tester, {WorkflowFileType.research: _file('# 見出し\n${'あ' * 60000}')});
      expect(find.byType(MarkdownBody), findsNothing);
      expect(find.textContaining('60,006文字'), findsOneWidget);
    });

    testWidgets('閾値以下の本文は Markdown のまま描く', (tester) async {
      final body = '# 見出し\n${List.generate(2000, (i) => '- 項目 $i').join('\n')}';
      await _pump(tester, {WorkflowFileType.research: _file(body)});
      expect(find.byType(MarkdownBody), findsOneWidget);
      expect(find.byKey(const ValueKey('workflow-file-plain')), findsNothing);
    });
  });
}
