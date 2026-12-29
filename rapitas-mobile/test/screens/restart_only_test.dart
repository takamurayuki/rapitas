import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rapitas_mobile/models/task.dart';
import 'package:rapitas_mobile/providers/theme_data_provider.dart';
import 'package:rapitas_mobile/screens/settings/restart_only_action.dart';
import 'package:rapitas_mobile/services/deploy_service.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../support/restart_only_fakes.dart';
import '../support/theme_auto_run_fakes.dart';

void main() {
  group('restartOnlyDialogMessage', () {
    test('実行中のタスクと自動実行の件数、再起動後にどうなるかを書く', () {
      final message = restartOnlyDialogMessage(const RestartImpact(runningTasks: 2, runningAutoRuns: 1));
      expect(message, contains('実行中のタスクが 2 件あります'));
      expect(message, contains('中断したところから自動で再開はされません'));
      expect(message, contains('自動実行中のテーマが 1 件あります。自動実行の設定は維持され、バックエンド起動の約1分後に再開します。'));
      expect(message, isNot(contains('止まらず')));
    });

    test('どちらも無ければ、その旨だけ', () {
      final message = restartOnlyDialogMessage(const RestartImpact(runningTasks: 0, runningAutoRuns: 0));
      expect(message, contains('実行中のタスクはありません'));
      expect(message, isNot(contains('自動実行中のテーマ')));
      expect(message, isNot(contains('中断')));
    });

    test('取得できなかったら件数を出さず、一般的な注意にする', () {
      final message = restartOnlyDialogMessage(const RestartImpact(runningTasks: null, runningAutoRuns: null));
      expect(message, contains('実行中のタスクを確認できませんでした'));
      expect(message, contains('自動実行の状態を確認できませんでした。自動実行の設定は維持され、バックエンド起動の約1分後に再開します。'));
      expect(message, isNot(contains('実行中のタスクはありません')));
    });

    // dev.js も restart-only では取り込みを省略するようになったので、例外の注記は無い
    test('更新を取り込まないことを書き、dev.js の注記は出さない', () {
      final message = restartOnlyDialogMessage(const RestartImpact(runningTasks: 0, runningAutoRuns: 0));
      expect(message, contains('更新の取り込みや、作業中の変更の確認はしません'));
      expect(message, isNot(contains('dev.js')));
      expect(message, isNot(contains('※')));
    });
  });

  group('loadRestartImpact', () {
    test('実行中タスクを数え、開発テーマの自動実行のうち running だけを数える', () async {
      final autoRuns = FakeThemeAutoRunService({'1': runningSnapshot('1'), '2': pausedSnapshot('2')});
      final impact = await loadRestartImpact(
        executingTasks: () async => dummyExecuting(3),
        themes: () async => dummyThemes,
        autoRun: autoRuns.getAutoRun,
      );
      expect(impact.runningTasks, 3);
      expect(impact.runningAutoRuns, 1);
      // 開発テーマでない 3 は問い合わせない
      expect(autoRuns.fetched..sort(), ['1', '2']);
    });

    test('片方の取得に失敗しても、もう片方は数える', () async {
      final impact = await loadRestartImpact(
        executingTasks: () async => throw const FormatException('x'),
        themes: () async => dummyThemes,
        autoRun: FakeThemeAutoRunService({'1': runningSnapshot('1')}).getAutoRun,
      );
      expect(impact.runningTasks, isNull);
      expect(impact.runningAutoRuns, 1);
    });

    // 一部のテーマだけ数えると少なく見せてしまう
    test('自動実行の状態が1件でも取れなければ、件数は不明にする', () async {
      final impact = await loadRestartImpact(
        executingTasks: () async => const [],
        themes: () async => dummyThemes,
        autoRun: (id) async => id == '2' ? throw StateError('x') : runningSnapshot(id),
      );
      expect(impact.runningTasks, 0);
      expect(impact.runningAutoRuns, isNull);
    });
  });

  group('接続セクションの「再起動だけ」', () {
    late FakeDeployService deploy;
    late FakeExecutingAgent agent;
    late FakeThemeAutoRunService autoRuns;

    setUp(() {
      SharedPreferences.setMockInitialValues({});
      deploy = FakeDeployService();
      agent = FakeExecutingAgent(dummyExecuting(2));
      autoRuns = FakeThemeAutoRunService({'1': runningSnapshot('1')});
    });

    Future<void> pumpSection(WidgetTester tester, {List<TaskTheme> Function()? currentThemes}) async {
      tester.view.physicalSize = const Size(1170, 2532);
      tester.view.devicePixelRatio = 3;
      addTearDown(tester.view.reset);
      await tester.pumpWidget(ProviderScope(
        overrides: restartOnlyOverrides(
          deploy: deploy,
          agent: agent,
          autoRuns: autoRuns,
          currentThemes: currentThemes,
        ),
        child: connectionSectionApp(),
      ));
      await tester.pumpAndSettle();
    }

    Future<void> openDialog(WidgetTester tester) async {
      await tester.tap(find.text(restartOnlyTitle));
      await tester.pumpAndSettle();
    }

    testWidgets('既存の「デスクトップを再起動」と並んで出る', (tester) async {
      await pumpSection(tester);
      expect(find.text('デスクトップを再起動'), findsOneWidget);
      expect(find.text(restartOnlyTitle), findsOneWidget);
    });

    testWidgets('タップで件数入りの確認ダイアログを出し、キャンセルなら何もしない', (tester) async {
      await pumpSection(tester);
      await openDialog(tester);

      expect(find.byType(AlertDialog), findsOneWidget);
      expect(find.textContaining('実行中のタスクが 2 件あります'), findsOneWidget);
      expect(find.textContaining('自動実行中のテーマが 1 件あります'), findsOneWidget);

      await tester.tap(find.text('キャンセル'));
      await tester.pumpAndSettle();
      expect(deploy.restartCalls, 0);
      expect(deploy.deployCalls, 0);
    });

    // キャッシュ済みの一覧で数えると、後から自動実行を始めたテーマを見落とす
    testWidgets('自動実行は、確認の時点でテーマ一覧を取り直して数える', (tester) async {
      var themes = <TaskTheme>[];
      await pumpSection(tester, currentThemes: () => themes);
      final container = ProviderScope.containerOf(tester.element(find.text(restartOnlyTitle)));
      expect(await container.read(themeListProvider.future), isEmpty);
      themes = dummyThemes;

      await openDialog(tester);
      expect(find.textContaining('自動実行中のテーマが 1 件あります'), findsOneWidget);
      await tester.tap(find.text('キャンセル'));
      await tester.pumpAndSettle();
    });

    testWidgets('取得に失敗しても、一般的な注意文でダイアログを出す', (tester) async {
      agent.fail = true;
      await pumpSection(tester);
      await openDialog(tester);
      expect(find.textContaining('実行中のタスクを確認できませんでした'), findsOneWidget);
      // 開いたままだと二重実行防止の印が残り、後のテストのタップが無視される
      await tester.tap(find.text('キャンセル'));
      await tester.pumpAndSettle();
    });

    testWidgets('確定すると POST /deploy/restart だけを呼び、依頼の表示を出す', (tester) async {
      await pumpSection(tester);
      await openDialog(tester);
      await tester.tap(find.text('再起動する'));
      await tester.pumpAndSettle();

      expect(deploy.restartCalls, 1);
      expect(deploy.deployCalls, 0);
      expect(find.text('再起動を依頼しました。再接続まで少しお待ちください'), findsOneWidget);
    });

    testWidgets('依頼済み（already-restarting）も同じ依頼の表示にする', (tester) async {
      deploy.result = const RestartOnlyResult(restarting: true, reason: 'already-restarting');
      await pumpSection(tester);
      await openDialog(tester);
      await tester.tap(find.text('再起動する'));
      await tester.pumpAndSettle();
      expect(find.text('再起動を依頼しました。再接続まで少しお待ちください'), findsOneWidget);
    });

    testWidgets('拒否（409）は理由を出し、依頼の表示は出さない', (tester) async {
      deploy.failWith = 'no-restart-supervisor';
      await pumpSection(tester);
      await openDialog(tester);
      await tester.tap(find.text('再起動する'));
      await tester.pumpAndSettle();

      expect(find.text('この起動方法では、スマホからの再起動は使えません'), findsOneWidget);
      expect(find.text('再起動を依頼しました。再接続まで少しお待ちください'), findsNothing);
    });

    testWidgets('届かなかったときは失敗として出す', (tester) async {
      deploy.failWith = 'network';
      await pumpSection(tester);
      await openDialog(tester);
      await tester.tap(find.text('再起動する'));
      await tester.pumpAndSettle();

      expect(find.text('デスクトップに届きませんでした。接続を確認してください'), findsOneWidget);
      expect(find.text('再起動を依頼しました。再接続まで少しお待ちください'), findsNothing);
    });
  });
}
