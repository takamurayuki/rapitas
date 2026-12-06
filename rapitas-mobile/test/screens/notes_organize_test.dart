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
    });
    expect(r.moved.single.folderName, 'F');
    expect(r.createdFolders, ['F']);
    expect(r.hasLeftovers, isTrue);
    expect(r.deferredReasons, {'move_cap': 2});
    final run = OrganizeRun.fromJson({'id': 1, 'status': 'failed', 'startedAt': '2026-12-05T09:30:00.000Z'});
    expect(run.status, 'failed');
    expect(run.hasLeftovers, isFalse);
  });
}
