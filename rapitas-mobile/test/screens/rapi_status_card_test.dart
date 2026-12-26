import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rapitas_mobile/models/rapi.dart';
import 'package:rapitas_mobile/models/rapi_chat/rapi_snapshot_encode.dart';
import 'package:rapitas_mobile/providers/rapi_chat_provider.dart';
import 'package:rapitas_mobile/providers/service_providers.dart';
import 'package:rapitas_mobile/screens/rapi/rapi_screen.dart';
import 'package:rapitas_mobile/screens/rapi/rapi_space_widgets.dart';
import 'package:rapitas_mobile/screens/rapi/rapi_status_card.dart';
import 'package:rapitas_mobile/services/assistant_service.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../support/rapi_space_fakes.dart';
import '../support/rapi_space_screen.dart';

// 状況カード（nav85 §6）：節の見出し・行・注記・失敗の節・確認時刻、読み込み中と全体の取得失敗。
// 行と注記はバックエンドの文のまま出す。描き直しで取り直さず、記録のカードも取り直さない。

final _answer = RapiStatusAnswer(
  focus: 'running',
  sections: const [
    RapiStatusSection(key: 'slots', lines: [
      'テーマ「rapitas」（一時停止中）: 処理済み 0件 — 最終エラー: CI failed',
      'テーマ「rapitas」（一時停止中）先頭: #1600（タスクが見つかりません）',
    ], notes: [
      'サイクルログを読めませんでした（PR との重なりは未確認）',
    ]),
    RapiStatusSection(key: 'awaitingCi', lines: ['取得に失敗しました'], failed: true),
    RapiStatusSection(key: 'unreadNotices', lines: ['未読の知らせはありません']),
    RapiStatusSection(key: 'futureKey', lines: ['新しい節']),
  ],
  checkedAt: DateTime.utc(2026, 12, 26, 3, 4),
);

Future<void> _pumpCard(WidgetTester tester, RapiStatusCard card) => tester.pumpWidget(
    MaterialApp(home: Scaffold(body: SingleChildScrollView(child: RapiStatusCardView(card: card)))));

/// 振り分けを status にし、状況の取得を [answer] を完了するまで止めておく AssistantService
class _StatusAssistant implements AssistantService {
  final List<String> asked = [];
  final List<Completer<RapiStatusAnswer>> pending = [];

  @override
  Future<RoutedIntent> routeIntent(String text, {bool hasOpenTask = false}) async =>
      const RoutedIntent(intent: 'status', reason: '状況の確認');

  @override
  Future<RapiStatusAnswer> status(String text) {
    asked.add(text);
    final c = Completer<RapiStatusAnswer>();
    pending.add(c);
    return c.future;
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

void main() {
  group('カードの表示', () {
    testWidgets('節の見出し・行・注記・確認時刻を出し、行と注記は文のまま', (tester) async {
      await _pumpCard(tester, RapiStatusCard(text: 'a').loaded(_answer));
      expect(find.text(rapiStatusTitle), findsOneWidget);
      expect(find.text('枠のタスク'), findsOneWidget);
      expect(find.text('CI 待ち'), findsOneWidget);
      expect(find.text('未読の知らせ'), findsOneWidget);
      // 知らない節は鍵のまま見出しにする（デスクトップと同じ）
      expect(find.text('futureKey'), findsOneWidget);
      expect(find.text('テーマ「rapitas」（一時停止中）: 処理済み 0件 — 最終エラー: CI failed'), findsOneWidget);
      expect(find.text('テーマ「rapitas」（一時停止中）先頭: #1600（タスクが見つかりません）'), findsOneWidget);
      expect(find.text('サイクルログを読めませんでした（PR との重なりは未確認）'), findsOneWidget);
      final checked = tester.widget<Text>(find.byKey(const ValueKey('rapi-status-checked-at')));
      expect(checked.data, rapiStatusCheckedLabel(DateTime.utc(2026, 12, 26, 3, 4)));
      expect(checked.data, startsWith('確認 '));
    });

    testWidgets('失敗した節は失敗の印付きで出し、ほかの節は普通に出す', (tester) async {
      await _pumpCard(tester, RapiStatusCard(text: 'a').loaded(_answer));
      final failed = find.byKey(const ValueKey('rapi-status-section-awaitingCi'));
      expect(find.descendant(of: failed, matching: find.byIcon(Icons.error_outline)), findsOneWidget);
      expect(find.descendant(of: failed, matching: find.text('取得に失敗しました')), findsOneWidget);
      final slots = find.byKey(const ValueKey('rapi-status-section-slots'));
      expect(find.descendant(of: slots, matching: find.byIcon(Icons.error_outline)), findsNothing);
    });

    testWidgets('読み込み中は読み込み中の文だけ、確認時刻は無い', (tester) async {
      await _pumpCard(tester, const RapiStatusCard(text: 'a'));
      expect(find.byKey(const ValueKey('rapi-status-loading')), findsOneWidget);
      expect(find.text(rapiStatusLoadingText), findsOneWidget);
      expect(find.byKey(const ValueKey('rapi-status-checked-at')), findsNothing);
      expect(find.byKey(const ValueKey('rapi-status-error')), findsNothing);
    });

    testWidgets('全体の取得に失敗したらカード内にエラーを出す', (tester) async {
      await _pumpCard(tester, const RapiStatusCard(text: 'a').failed());
      expect(find.text(rapiStatusErrorText), findsOneWidget);
      expect(find.byKey(const ValueKey('rapi-status-loading')), findsNothing);
    });

    testWidgets('長い行は折り返して、はみ出さない', (tester) async {
      tester.view.physicalSize = const Size(320 * 3, 640 * 3);
      tester.view.devicePixelRatio = 3;
      addTearDown(tester.view.reset);
      await _pumpCard(
          tester,
          RapiStatusCard(text: 'a').loaded(RapiStatusAnswer(focus: 'running', sections: [
            RapiStatusSection(key: 'slots', lines: ['テーマ「とても長いテーマ名」（停止処理中）: ${'あ' * 200}']),
          ])));
      expect(tester.takeException(), isNull);
    });
  });

  group('ラピの画面', () {
    testWidgets('取得中はカードに読み込み中を出し、届いたら節を出す。描き直しでは取り直さない', (tester) async {
      final assistant = _StatusAssistant();
      final container = ProviderContainer(
          overrides: [assistantServiceProvider.overrideWithValue(assistant)]);
      addTearDown(container.dispose);
      tester.view.physicalSize = const Size(390 * 3, 844 * 3);
      tester.view.devicePixelRatio = 3;
      addTearDown(tester.view.reset);
      await tester.pumpWidget(UncontrolledProviderScope(
          container: container, child: const MaterialApp(home: RapiScreen())));
      await tester.pump();

      await tester.enterText(find.byType(TextField), '自動実行の状況は？');
      await tester.pump();
      await tester.tap(find.byKey(const ValueKey('rapi-send')));
      await tester.pump();
      await tester.pump();
      expect(find.byKey(const ValueKey('rapi-status-loading')), findsOneWidget);
      expect(find.text('状況の確認として受け取りました — 状況の確認'), findsOneWidget);
      expect(assistant.asked, ['自動実行の状況は？']);

      assistant.pending.single.complete(_answer);
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey('rapi-status-loading')), findsNothing);
      expect(find.text('枠のタスク'), findsOneWidget);

      // 入力・描き直し・画面の作り直しでは取り直さない（1回の送信につき要求は1回）
      await tester.enterText(find.byType(TextField), '書きかけ');
      await tester.pump();
      await tester.pumpWidget(UncontrolledProviderScope(
          container: container, child: const MaterialApp(home: RapiScreen(key: ValueKey('again')))));
      await tester.pumpAndSettle();
      expect(find.text('枠のタスク'), findsOneWidget);
      expect(assistant.asked, hasLength(1));
    });
  });

  group('会話スペースの記録', () {
    setUp(() => SharedPreferences.setMockInitialValues({}));

    testWidgets('記録の状況カードは「記録」の枠で保存時点のまま出し、取り直さない', (tester) async {
      final server = FakeSpaceServer();
      final s = server.seed(title: '記録');
      server.addRow(
          s,
          encodeRapiMessage(
              RapiMessage(
                  id: 1,
                  role: RapiRole.assistant,
                  status: RapiStatusCard(text: '自動実行の状況は？').loaded(_answer)),
              clientId: 'status1')!);
      final prefs = {'rapiLastSpaceId.v1:http://localhost:3001': 'space:${s.id}'};
      final app = await pumpSpaceScreen(tester, server, prefs);

      expect(find.text('枠のタスク'), findsOneWidget);
      expect(find.text('テーマ「rapitas」（一時停止中）: 処理済み 0件 — 最終エラー: CI failed'), findsOneWidget);
      expect(find.textContaining('記録 ·'), findsOneWidget);
      expect(find.text(rapiStatusArchivedNote), findsOneWidget);
      expect(find.byKey(const ValueKey('rapi-status-checked-at')), findsOneWidget);
      expect(app.assistant.statusCalls, 0);
    });
  });
}
