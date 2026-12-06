import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:go_router/go_router.dart';
import 'package:rapitas_mobile/models/note.dart';
import 'package:rapitas_mobile/models/rapi.dart';
import 'package:rapitas_mobile/providers/rapi_chat_provider.dart';
import 'package:rapitas_mobile/providers/service_providers.dart';
import 'package:rapitas_mobile/screens/rapi/rapi_note_refs.dart';

import '../support/note_fakes.dart';

// 返答の下の出典のチップ（nav78 設計 §2.5）：見出しは「回答時に渡したノート」、押すとノート詳細へ、
// 削除済み・他のワークスペース（サーバーが 404 ＝ getNote が null）のノートは「参照できないノート」
// にして移らない。中身はすべてダミー。

const _refs = [
  RapiNoteReference(noteId: 'n-1', title: '【ダミー】ソラマメ計画メモ'),
  RapiNoteReference(noteId: 'gone', title: '【ダミー】消したメモ'),
];

void main() {
  late FakeNoteService notes;
  late List<String> opened;

  setUp(() {
    notes = FakeNoteService([const Note(id: 'n-1', title: '【ダミー】ソラマメ計画メモ', content: '本文')]);
    opened = [];
  });

  Future<void> pump(WidgetTester tester, Widget child) async {
    final router = GoRouter(routes: [
      GoRoute(path: '/', builder: (_, __) => Scaffold(body: SingleChildScrollView(child: child))),
      GoRoute(
        path: '/notes/:id',
        builder: (_, state) {
          opened.add(state.pathParameters['id']!);
          return const Scaffold(body: Text('ノート詳細'));
        },
      ),
    ]);
    await tester.pumpWidget(ProviderScope(
      overrides: [noteServiceProvider.overrideWithValue(notes)],
      child: MaterialApp.router(routerConfig: router),
    ));
    await tester.pump();
  }

  testWidgets('見出しは「回答時に渡したノート」で、渡したノートのタイトルが並ぶ', (tester) async {
    await pump(tester, const RapiNoteRefsView(references: _refs));
    expect(find.text(rapiNoteRefsHeading), findsOneWidget);
    expect(find.text('回答時に渡したノート'), findsOneWidget);
    expect(find.textContaining('参照したノート'), findsNothing);
    expect(find.textContaining('使ったノート'), findsNothing);
    expect(find.text('【ダミー】ソラマメ計画メモ'), findsOneWidget);
    expect(find.text('【ダミー】消したメモ'), findsOneWidget);
  });

  testWidgets('チップを押すとノート詳細（NotePaths.detailPath）を開く', (tester) async {
    await pump(tester, const RapiNoteRefsView(references: _refs));
    await tester.tap(find.byKey(const ValueKey('rapi-note-ref-n-1')));
    await tester.pumpAndSettle();
    expect(opened, ['n-1']);
    expect(find.text('ノート詳細'), findsOneWidget);
  });

  testWidgets('見つからないノートは「参照できないノート」になり、ノートへ移らない', (tester) async {
    await pump(tester, const RapiNoteRefsView(references: _refs));
    await tester.tap(find.byKey(const ValueKey('rapi-note-ref-gone')));
    await tester.pumpAndSettle();
    expect(opened, isEmpty);
    expect(find.text(rapiNoteRefUnavailable), findsOneWidget);
    // もう一度押しても移らない
    await tester.tap(find.byKey(const ValueKey('rapi-note-ref-gone')), warnIfMissed: false);
    await tester.pumpAndSettle();
    expect(opened, isEmpty);
  });

  test('返答の下部：出典が無ければ従来どおり「ノートに保存」だけ、あればチップも付く', () {
    const plain = RapiMessage(id: 1, role: RapiRole.assistant, text: '答え');
    const withRefs =
        RapiMessage(id: 2, role: RapiRole.assistant, text: '答え', noteReferences: _refs);
    expect(rapiReplyFooter(plain), isNot(isA<Column>()));
    expect(rapiReplyFooter(withRefs), isA<Column>());
    // 挨拶など保存ボタンの付かない行でも、出典があればチップは出す
    const localWithRefs = RapiMessage(
        id: 3, role: RapiRole.assistant, text: '答え', localOnly: true, noteReferences: _refs);
    expect(rapiReplyFooter(localWithRefs), isA<RapiNoteRefsView>());
  });
}
