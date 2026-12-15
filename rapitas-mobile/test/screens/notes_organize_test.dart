import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rapitas_mobile/models/note_organize.dart';
import 'package:rapitas_mobile/providers/service_providers.dart';
import 'package:rapitas_mobile/screens/notes/notes_screen.dart';

import '../support/note_fakes.dart';

// ノート一覧の「フォルダに整理」（nav78 §3.7）。データはすべてダミー。
// スマホのノート画面はフォルダを表示しないので、結果は移動先のフォルダ名で確かめる。

const _result = OrganizeResult(
  runId: 8,
  status: 'partial',
  moved: [
    OrganizeMovedNote(noteId: 'd1', title: '【ダミー】京都旅行の持ち物', folderName: '旅行'),
    OrganizeMovedNote(noteId: 'd2', title: '', folderName: '家計'),
  ],
  createdFolders: ['旅行'],
  deferredCount: 3,
  deferredReasons: {'move_cap': 3},
);

Future<void> _pump(WidgetTester tester, FakeNoteService service) async {
  await tester.pumpWidget(ProviderScope(
    overrides: [noteServiceProvider.overrideWithValue(service)],
    child: const MaterialApp(home: NotesScreen()),
  ));
  await tester.pumpAndSettle();
}

void main() {
  late FakeNoteService service;
  setUp(() => service = FakeNoteService(dummyNotes()));

  testWidgets('前回の自動整理を一覧の上に出す', (tester) async {
    service.lastRun = OrganizeRun(
      id: 7,
      status: 'succeeded',
      movedCount: 4,
      createdFolders: 1,
      startedAt: DateTime(2026, 12, 5, 18, 30),
    );
    await _pump(tester, service);
    expect(find.text('前回の自動整理（2026/12/05 18:30）：4件を移動し、フォルダを1件作りました'), findsOneWidget);
  });

  // nav78 §4.3-4：定期実行の記録も、サーバーの応答の形のまま前回の自動整理として出る。
  testWidgets('定期実行の記録も前回の自動整理として出す', (tester) async {
    service.lastRun = OrganizeRun.fromJson({
      'id': 9,
      'trigger': 'scheduled',
      'status': 'partial',
      'movedCount': 2,
      'createdFolders': 0,
      'skippedCount': 0,
      'failedCount': 0,
      'deferredCount': 1,
      'deferredReasons': {'move_cap': 1},
      'errorSummary': null,
      'startedAt': '2026-12-05T09:30:00.000Z',
      'finishedAt': '2026-12-05T09:30:02.000Z',
    });
    await _pump(tester, service);
    expect(find.textContaining('前回の自動整理（'), findsOneWidget);
    expect(find.textContaining('2件を移動し、フォルダを0件作りました'), findsOneWidget);
    expect(find.textContaining('残りは次回'), findsOneWidget);
  });

  testWidgets('記録が無ければ前回の表示は出さない', (tester) async {
    await _pump(tester, service);
    expect(find.textContaining('前回の自動整理'), findsNothing);
  });

  testWidgets('整理ボタンで実行し、件数・移動の一覧・残りの案内を出す', (tester) async {
    service.organizeResult = _result;
    await _pump(tester, service);
    await tester.tap(find.byTooltip('フォルダに整理'));
    await tester.pumpAndSettle();
    expect(service.calls, contains('organize'));
    expect(find.text('2件を移動し、フォルダを1件作りました'), findsOneWidget);
    expect(find.text('【ダミー】京都旅行の持ち物'), findsOneWidget);
    expect(find.text('→ 旅行'), findsOneWidget);
    expect(find.text('(無題)'), findsWidgets);
    expect(find.text('→ 家計'), findsOneWidget);
    expect(find.text('残りは次回の整理で扱います'), findsOneWidget);
  });

  testWidgets('残りが無ければ案内は出さない', (tester) async {
    service.organizeResult = const OrganizeResult(
      runId: 9,
      status: 'succeeded',
      moved: [OrganizeMovedNote(noteId: 'd1', title: '【ダミー】メモ', folderName: '雑記')],
      createdFolders: [],
    );
    await _pump(tester, service);
    await tester.tap(find.byTooltip('フォルダに整理'));
    await tester.pumpAndSettle();
    expect(find.text('1件を移動し、フォルダを0件作りました'), findsOneWidget);
    expect(find.text('残りは次回の整理で扱います'), findsNothing);
  });

  testWidgets('実行中（409）なら知らせて結果は出さない', (tester) async {
    service.organizeBusy = true;
    await _pump(tester, service);
    await tester.tap(find.byTooltip('フォルダに整理'));
    await tester.pumpAndSettle();
    expect(find.text('自動整理を実行中です。終わってからもう一度お試しください。'), findsOneWidget);
    expect(find.textContaining('件を移動し'), findsNothing);
  });

  testWidgets('打ち切った実行（failed）は失敗として、確定した件数と残りの案内を出す', (tester) async {
    service.organizeResult = const OrganizeResult(
      runId: 10,
      status: 'failed',
      moved: [OrganizeMovedNote(noteId: 'd1', title: '【ダミー】メモ', folderName: '雑記')],
      createdFolders: [],
      failedCount: 10,
      deferredCount: 20,
      deferredReasons: {'aborted': 20},
      errorSummary: 'aborted_after_consecutive_failures; move_failed:Error=10',
    );
    await _pump(tester, service);
    await tester.tap(find.byTooltip('フォルダに整理'));
    await tester.pumpAndSettle();
    expect(find.text('書き込みの失敗が続いたため、整理を途中で打ち切りました'), findsOneWidget);
    expect(find.text('打ち切りまでに1件を移動し、フォルダを0件作りました'), findsOneWidget);
    expect(find.text('1件を移動し、フォルダを0件作りました'), findsNothing);
    expect(find.text('→ 雑記'), findsOneWidget);
    expect(find.text('残りは次回の整理で扱います'), findsOneWidget);
  });

  testWidgets('連続失敗以外で打ち切った実行（failed）は、原因を書き込みの失敗と言わない', (tester) async {
    service.organizeResult = const OrganizeResult(
      runId: 12,
      status: 'failed',
      moved: [OrganizeMovedNote(noteId: 'd1', title: '【ダミー】メモ', folderName: '雑記')],
      createdFolders: [],
      deferredCount: 2,
      deferredReasons: {'aborted': 2},
      errorSummary: 'run_failed:Error=1',
    );
    await _pump(tester, service);
    await tester.tap(find.byTooltip('フォルダに整理'));
    await tester.pumpAndSettle();
    expect(find.text('整理を途中で打ち切りました'), findsOneWidget);
    expect(find.textContaining('書き込みの失敗'), findsNothing);
    expect(find.text('打ち切りまでに1件を移動し、フォルダを0件作りました'), findsOneWidget);
  });

  testWidgets('打ち切った前回の実行は、確定した件数と残りの案内を添えて出す', (tester) async {
    service.lastRun = OrganizeRun(
      id: 7,
      status: 'failed',
      movedCount: 4,
      createdFolders: 1,
      deferredCount: 20,
      startedAt: DateTime(2026, 12, 5, 18, 30),
    );
    await _pump(tester, service);
    expect(
      find.text('前回の自動整理（2026/12/05 18:30）は完了できませんでした（4件を移動し、フォルダを1件作りました）。残りは次回の整理で扱います'),
      findsOneWidget,
    );
  });

  testWidgets('実行中に画面を離れても、応答後に破棄済みの ref を使わない', (tester) async {
    final gate = Completer<void>();
    service.organizeGate = gate;
    service.organizeResult = const OrganizeResult(
      runId: 11,
      status: 'succeeded',
      moved: [OrganizeMovedNote(noteId: 'd1', title: '【ダミー】メモ', folderName: '雑記')],
      createdFolders: [],
    );
    Widget app(Widget home) => ProviderScope(
          overrides: [noteServiceProvider.overrideWithValue(service)],
          child: MaterialApp(home: home),
        );
    await tester.pumpWidget(app(const NotesScreen()));
    await tester.pumpAndSettle();
    await tester.tap(find.byTooltip('フォルダに整理'));
    await tester.pump();
    // 応答の前に画面を離れる（同じ ProviderScope のまま、ノート画面だけを外す）。
    await tester.pumpWidget(app(const Scaffold(body: Text('別の画面'))));
    gate.complete();
    await tester.pumpAndSettle();
    expect(tester.takeException(), isNull);
    expect(service.calls, contains('organize'));
    expect(find.textContaining('件を移動し'), findsNothing);
  });

  Future<void> leaveDuringRun(WidgetTester tester) async {
    final gate = Completer<void>();
    service.organizeGate = gate;
    Widget app(Widget home) => ProviderScope(
          overrides: [noteServiceProvider.overrideWithValue(service)],
          child: MaterialApp(home: home),
        );
    await tester.pumpWidget(app(const NotesScreen()));
    await tester.pumpAndSettle();
    await tester.tap(find.byTooltip('フォルダに整理'));
    await tester.pump();
    await tester.pumpWidget(app(const Scaffold(body: Text('別の画面'))));
    gate.complete();
    await tester.pumpAndSettle();
  }

  testWidgets('実行中（409）の応答が画面を離れた後に来ても、何も表示しない', (tester) async {
    service.organizeBusy = true;
    await leaveDuringRun(tester);
    expect(tester.takeException(), isNull);
    expect(service.calls, contains('organize'));
    expect(find.text('自動整理を実行中です。終わってからもう一度お試しください。'), findsNothing);
    expect(find.text('別の画面'), findsOneWidget);
  });

  testWidgets('通信失敗が画面を離れた後に来ても、何も表示しない', (tester) async {
    service.organizeError = Exception('dummy network failure');
    await leaveDuringRun(tester);
    expect(tester.takeException(), isNull);
    expect(service.calls, contains('organize'));
    expect(find.text('フォルダに整理できませんでした'), findsNothing);
    expect(find.text('別の画面'), findsOneWidget);
  });

  testWidgets('画面にいる間の通信失敗は知らせる', (tester) async {
    service.organizeError = Exception('dummy network failure');
    await _pump(tester, service);
    await tester.tap(find.byTooltip('フォルダに整理'));
    await tester.pumpAndSettle();
    expect(find.text('フォルダに整理できませんでした'), findsOneWidget);
  });

  test('応答の JSON を読む', () {
    final r = OrganizeResult.fromJson({
      'runId': 3,
      'status': 'partial',
      'moved': [
        {'noteId': 'a', 'title': 't', 'folderName': 'F'},
      ],
      'createdFolders': [
        {'id': 1, 'name': 'F'},
      ],
      'skippedCount': 0,
      'failedCount': 1,
      'deferredCount': 2,
      'deferredReasons': {'move_cap': 2},
      'errorSummary': 'aborted_after_consecutive_failures; move_failed:Error=1',
    });
    expect(r.errorSummary, 'aborted_after_consecutive_failures; move_failed:Error=1');
    expect(r.stoppedByWriteFailures, isTrue);
    expect(OrganizeResult.fromJson({'status': 'failed', 'errorSummary': 'run_failed:Error=1'}).stoppedByWriteFailures, isFalse);
    expect(OrganizeResult.fromJson({'status': 'failed'}).stoppedByWriteFailures, isFalse);
    expect(r.moved.single.folderName, 'F');
    expect(r.createdFolders, ['F']);
    expect(r.hasLeftovers, isTrue);
    expect(r.deferredReasons, {'move_cap': 2});
    final run = OrganizeRun.fromJson({'id': 1, 'status': 'failed', 'startedAt': '2026-12-05T09:30:00.000Z'});
    expect(run.status, 'failed');
    expect(run.hasLeftovers, isFalse);
  });
}
