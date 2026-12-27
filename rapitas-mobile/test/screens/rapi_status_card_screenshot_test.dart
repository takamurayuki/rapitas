/// nav85 captures with DUMMY data for visual review (390pt wide, real Noto
/// CJK fonts, MaterialIcons and Noto Color Emoji) of the status card in ラピ's chat:
/// (1) "自動実行の状況は？" — a paused theme with its last error, a failed
/// section and a note, (2) a numbered question about one task, (3) the card
/// while it reads, (4) the card when the whole read failed.
///
/// Set RAPI_STATUS_SCREENSHOT_DIR to write them; CI leaves it unset, so the
/// test is skipped there.
library;

import 'dart:async';
import 'dart:io';
import 'dart:ui' as ui;

import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rapitas_mobile/config/theme.dart';
import 'package:rapitas_mobile/models/rapi.dart';
import 'package:rapitas_mobile/providers/rapi_chat_provider.dart';
import 'package:rapitas_mobile/providers/service_providers.dart';
import 'package:rapitas_mobile/screens/rapi/rapi_screen.dart';
import 'package:rapitas_mobile/services/assistant_service.dart';
import 'package:shared_preferences/shared_preferences.dart';

/// 振り分けを status にし、状況の取得を [answer] で返す（null なら取得中のまま・[fail] なら失敗）
class _ShotAssistant implements AssistantService {
  final RapiStatusAnswer? answer;
  final bool fail;

  _ShotAssistant(this.answer, {this.fail = false});

  @override
  Future<RoutedIntent> routeIntent(String text, {bool hasOpenTask = false}) async =>
      const RoutedIntent(intent: 'status', reason: '状況の確認');

  @override
  Future<RapiStatusAnswer> status(String text) {
    if (fail) return Future.error(Exception('network'));
    final a = answer;
    return a == null ? Completer<RapiStatusAnswer>().future : Future.value(a);
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

final _checkedAt = DateTime.now().toUtc();

final _running = RapiStatusAnswer(
  focus: 'running',
  checkedAt: _checkedAt,
  sections: const [
    RapiStatusSection(key: 'slots', lines: [
      'テーマ「【ダミー】rapitas」（実行中）: 処理済み 3件',
      'テーマ「【ダミー】rapitas」（実行中）先頭: #1600 【ダミー】ログイン画面の修正（状態: in-progress / 段階: in_progress）',
      'テーマ「【ダミー】rapitas」（実行中）2件目: #1601 【ダミー】通知設定の整理（状態: todo / 段階: plan_approved） — PR #812 と重なり（a.ts, b.ts）',
      'テーマ「【ダミー】ドキュメント」（一時停止中）: 処理済み 0件 — 最終エラー: 【ダミー】CI の lint が失敗したため停止しました',
      'テーマ「【ダミー】ドキュメント」（一時停止中）: 枠は空いています',
    ], notes: [
      '#1601 の依存先を読めませんでした（保留理由は不完全です）',
    ]),
    RapiStatusSection(key: 'awaitingCi', lines: ['取得に失敗しました'], failed: true),
    RapiStatusSection(key: 'awaitingApproval', lines: [
      '承認待ち: #1588 【ダミー】設定画面の分割 — 手動の承認待ち（12-26 09:12 から）',
    ]),
    RapiStatusSection(key: 'unreadNotices', lines: ['未読の知らせ 1件', '【ダミー】夜間の補充を実行しました']),
    RapiStatusSection(key: 'dailyReport', lines: ['今日の日報はまだありません']),
  ],
);

final _task = RapiStatusAnswer(
  focus: 'task',
  taskId: 1601,
  checkedAt: _checkedAt,
  sections: const [
    RapiStatusSection(key: 'task', lines: ['#1601 【ダミー】通知設定の整理（状態: todo / 段階: plan_approved）']),
    RapiStatusSection(key: 'agent', lines: ['いま動いている担当はいません']),
    RapiStatusSection(key: 'hold', lines: ['PR #812 と重なり（a.ts, b.ts）'], notes: [
      'サイクルログを読めませんでした（PR との重なりは未確認）',
    ]),
    RapiStatusSection(key: 'ci', lines: ['直近24時間の CI の記録はありません']),
    RapiStatusSection(key: 'bounces', lines: ['直近7日の差し戻しはありません']),
  ],
);

void main() {
  final dir = Platform.environment['RAPI_STATUS_SCREENSHOT_DIR'];

  testWidgets('writes dummy-data captures for nav85', (tester) async {
    SharedPreferences.setMockInitialValues({});
    await _loadRealFonts();
    tester.view.physicalSize = const Size(1170, 2532); // iPhone 幅 390pt × 3
    tester.view.devicePixelRatio = 3;
    addTearDown(tester.view.reset);
    debugDisableShadows = false;

    Future<void> shoot(String name, String text, _ShotAssistant assistant) async {
      final boundaryKey = GlobalKey();
      final container =
          ProviderContainer(overrides: [assistantServiceProvider.overrideWithValue(assistant)]);
      await tester.pumpWidget(RepaintBoundary(
        key: boundaryKey,
        child: Directionality(
          textDirection: TextDirection.ltr,
          child: Column(
            children: [
              Container(
                width: double.infinity,
                color: const Color(0xFFB71C1C),
                padding: const EdgeInsets.symmetric(vertical: 4),
                child: const Text(
                  'ダミーデータの確認画像（nav85）',
                  textAlign: TextAlign.center,
                  style: TextStyle(fontFamily: 'Roboto', fontSize: 12, color: Color(0xFFFFFFFF)),
                ),
              ),
              Expanded(
                child: UncontrolledProviderScope(
                  key: UniqueKey(),
                  container: container,
                  child: MaterialApp(
                    debugShowCheckedModeBanner: false,
                    theme: AppTheme.lightTheme,
                    home: const RapiScreen(),
                  ),
                ),
              ),
            ],
          ),
        ),
      ));
      await tester.pumpAndSettle();
      await tester.enterText(find.byType(TextField), text);
      await tester.pump();
      await tester.tap(find.byKey(const ValueKey('rapi-send')));
      await tester.pump();
      FocusManager.instance.primaryFocus?.unfocus();
      for (var i = 0; i < 10; i++) {
        await tester.pump(const Duration(milliseconds: 100));
      }
      final boundary = tester.renderObject<RenderRepaintBoundary>(find.byKey(boundaryKey));
      await tester.runAsync(() async {
        final image = await boundary.toImage(pixelRatio: 1);
        final bytes = await image.toByteData(format: ui.ImageByteFormat.png);
        final file = File('$dir/dummy_rapi_status_nav85_$name.png');
        file.parent.createSync(recursive: true);
        file.writeAsBytesSync(bytes!.buffer.asUint8List());
      });
      // 取得中のまま止めた送信が残るので、画面を外してから container を閉じる
      await tester.pumpWidget(const SizedBox());
      await tester.pump(const Duration(seconds: 5));
      container.dispose();
    }

    await shoot('1_auto_run', '自動実行の状況は？', _ShotAssistant(_running));
    await shoot('2_task', '#1601 はなぜ止まっている？', _ShotAssistant(_task));
    await shoot('3_loading', '自動実行の状況は？', _ShotAssistant(null));
    await shoot('4_failed', '自動実行の状況は？', _ShotAssistant(null, fail: true));
    debugDisableShadows = true;
  }, skip: dir == null);
}

/// Replaces the test font with real ones so the PNGs are readable.
Future<void> _loadRealFonts() async {
  final flutterRoot = Platform.environment['FLUTTER_ROOT'] ?? '';
  final fonts = <String, List<String>>{
    'Roboto': [
      '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
      '/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc',
    ],
    'MaterialIcons': ['$flutterRoot/bin/cache/artifacts/material_fonts/MaterialIcons-Regular.otf'],
    // 確認済みスタンプ（👀）の字形。RapiReadStamp が fontFamilyFallback でこの名前を引く
    'Noto Color Emoji': ['/usr/share/fonts/truetype/noto/NotoColorEmoji.ttf'],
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
