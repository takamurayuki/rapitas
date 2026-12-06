import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:rapitas_mobile/models/rapi.dart';
import 'package:rapitas_mobile/providers/rapi_chat_provider.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../support/rapi_space_fakes.dart';
import '../support/rapi_space_harness.dart';

// 会話スペースの出典（回答時に渡したノート。nav78 設計 §2.5・§4.1 条件13）：copilot/chat の応答の
// references を返答の行の payload に保存し、スペースを開き直すとその payload からチップの元が戻る。

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  late FakeSpaceServer server;
  late Map<String, String> prefs;

  setUp(() {
    SharedPreferences.setMockInitialValues({});
    server = FakeSpaceServer();
    prefs = {};
  });

  test('応答の references が返答の行の payload に入り、開き直すと戻る', () async {
    final a = await SpaceApp(server, prefs).start();
    a.assistant.references = [
      RapiNoteReference(noteId: 'n-1', title: '【ダミー】計画メモ', updatedAt: DateTime.utc(2026, 12, 1)),
    ];
    await a.say('ノートを見て、計画を教えて');
    await a.settle();

    final rows = server.spaces.values.single.rows;
    final reply = rows.singleWhere((r) => r.role == 'assistant');
    expect(reply.kind, 'text');
    expect(jsonDecode(reply.payload!), {
      'v': 1,
      'kind': 'text',
      'text': {
        'references': [
          {'noteId': 'n-1', 'title': '【ダミー】計画メモ', 'updatedAt': '2026-12-01T00:00:00.000Z'},
        ],
      },
    });
    // 発言の行は payload を持たない
    expect(rows.singleWhere((r) => r.role == 'user').payload, isNull);
    a.dispose();

    final b = await SpaceApp(server, prefs).start();
    final restored =
        b.chatState.messages.singleWhere((m) => m.archived && m.role == RapiRole.assistant);
    expect(restored.noteReferences.single.noteId, 'n-1');
    expect(restored.unsupported, isFalse);
    b.dispose();
  });

  test('references の無い返答の行は従来どおり payload を持たない', () async {
    final a = await SpaceApp(server, prefs).start();
    await a.say('こんにちは');
    await a.settle();
    final reply = server.spaces.values.single.rows.singleWhere((r) => r.role == 'assistant');
    expect(reply.payload, isNull);
    a.dispose();
  });
}
