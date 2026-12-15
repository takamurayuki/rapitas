import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:rapitas_mobile/models/rapi.dart';
import 'package:rapitas_mobile/models/rapi_chat/rapi_snapshot_decode.dart';
import 'package:rapitas_mobile/models/rapi_chat/rapi_snapshot_encode.dart';
import 'package:rapitas_mobile/models/rapi_chat/saved_message.dart';
import 'package:rapitas_mobile/providers/rapi_chat_provider.dart';

// 回答時に渡したノート（出典。nav78 設計 §2.5）：copilot/chat の応答・履歴の metadata の読み方と、
// 会話スペースの本文だけの行に持たせる payload の形（§2.5 の未確認事項を段階1で決めたもの）。

final _refs = [
  RapiNoteReference(
      noteId: 'n-1', title: 'ソラマメ計画メモ', updatedAt: DateTime.utc(2026, 12, 1, 9)),
  const RapiNoteReference(noteId: 'n-2', title: '会議メモ'),
];

RapiMessage _roundTrip(RapiMessage m) {
  final saved = encodeRapiMessage(m, clientId: 'c1', createdAt: DateTime.utc(2026, 12, 6))!;
  final parsed = SavedMessage.tryParse(jsonDecode(jsonEncode(saved.toJson())))!;
  return decodeSavedMessage(parsed, id: 3);
}

SavedMessage _textRow(String? payload) =>
    SavedMessage(clientId: 'c', role: 'assistant', kind: 'text', text: '本文', payload: payload);

void main() {
  group('CopilotReply.references', () {
    test('応答の references を並びのまま読む', () {
      final reply = CopilotReply.fromJson({
        'content': '答え',
        'references': [
          {'noteId': 'n-1', 'title': 'A', 'updatedAt': '2026-12-01T09:00:00.000Z'},
          {'noteId': 'n-2', 'title': 'B', 'updatedAt': '2026-11-30T09:00:00.000Z'},
        ],
      });
      expect(reply.references.map((r) => r.noteId), ['n-1', 'n-2']);
      expect(reply.references.first.updatedAt, DateTime.utc(2026, 12, 1, 9));
    });

    test('references の無い応答（旧版のサーバー）は空', () {
      expect(CopilotReply.fromJson({'content': '答え'}).references, isEmpty);
    });

    test('形の違う値・noteId の無い項目は飛ばす', () {
      expect(CopilotReply.fromJson({'content': 'x', 'references': 'oops'}).references, isEmpty);
      final reply = CopilotReply.fromJson({
        'content': 'x',
        'references': [
          42,
          {'title': 'id なし'},
          {'noteId': '', 'title': '空の id'},
          {'noteId': 'ok', 'title': 7, 'updatedAt': 'not a date'},
        ],
      });
      expect(reply.references, [const RapiNoteReference(noteId: 'ok', title: '')]);
    });
  });

  group('CopilotHistoryMessage.references（相談の履歴の metadata）', () {
    test('metadata の JSON 文字列から読む', () {
      final m = CopilotHistoryMessage.fromJson({
        'id': 1,
        'role': 'assistant',
        'content': '答え',
        'metadata': '{"references":[{"noteId":"n-1","title":"A","updatedAt":"2026-12-01T09:00:00Z"}]}',
      });
      expect(m.references.single.noteId, 'n-1');
    });

    test('"{}"・読めない値・無い metadata はチップを出さない（空）', () {
      for (final metadata in ['{}', 'not json', '[]', null, 5]) {
        final m = CopilotHistoryMessage.fromJson(
            {'id': 1, 'role': 'assistant', 'content': 'x', 'metadata': metadata});
        expect(m.references, isEmpty, reason: '$metadata');
      }
    });
  });

  group('会話スペースの payload の形', () {
    test('本文だけの返答の行：kind は text のまま、封筒 {"v":1,"kind":"text","text":{"references":[...]}}', () {
      final m = RapiMessage(
          id: 1, role: RapiRole.assistant, text: '答え', inHistory: true, noteReferences: _refs);
      final saved = encodeRapiMessage(m, clientId: 'c1')!;
      expect(saved.kind, 'text');
      expect(jsonDecode(saved.payload!), {
        'v': 1,
        'kind': 'text',
        'text': {
          'references': [
            {'noteId': 'n-1', 'title': 'ソラマメ計画メモ', 'updatedAt': '2026-12-01T09:00:00.000Z'},
            {'noteId': 'n-2', 'title': '会議メモ'},
          ],
        },
      });
    });

    test('出典の無い本文だけの行は従来どおり payload を持たない', () {
      final saved = encodeRapiMessage(
          const RapiMessage(id: 1, role: RapiRole.assistant, text: '答え', inHistory: true),
          clientId: 'c1')!;
      expect(saved.kind, 'text');
      expect(saved.payload, isNull);
    });

    test('保存して読み込むと出典が並びのまま戻り、本文・履歴の扱いは変わらない', () {
      final m = _roundTrip(RapiMessage(
          id: 1, role: RapiRole.assistant, text: '答え', inHistory: true, noteReferences: _refs));
      expect(m.text, '答え');
      expect(m.inHistory, isTrue);
      expect(m.archived, isTrue);
      expect(m.unsupported, isFalse);
      expect(m.noteReferences, _refs);
    });

    test('件数は rapiNoteRefsMax、タイトルは rapiNoteRefTitleMax 文字で切り、上限に収まる', () {
      final many = [
        for (var i = 0; i < 25; i++)
          RapiNoteReference(noteId: 'n-$i', title: 'あ' * 500, updatedAt: DateTime.utc(2026)),
      ];
      final saved = encodeRapiMessage(
          RapiMessage(id: 1, role: RapiRole.assistant, text: '答え', noteReferences: many),
          clientId: 'c1')!;
      expect(utf8.encode(saved.payload!).length, lessThan(rapiSnapshotMaxBytes));
      final back = decodeNoteRefsPayload(saved.payload);
      expect(back, hasLength(rapiNoteRefsMax));
      expect(back.first.title.length, rapiNoteRefTitleMax);
    });

    test('タイトルはコードポイント単位で切り、サロゲートペアを分断しない', () {
      // 絵文字1字は UTF-16 で2単位。101字の絵文字タイトルは 100 字（200単位）に切る。
      final emoji = '😀' * 101;
      final saved = encodeRapiMessage(
          RapiMessage(
            id: 1,
            role: RapiRole.assistant,
            text: '答え',
            noteReferences: [RapiNoteReference(noteId: 'n', title: emoji)],
          ),
          clientId: 'c1')!;
      final title = decodeNoteRefsPayload(saved.payload).single.title;
      expect(title.runes.length, rapiNoteRefTitleMax);
      expect(title, '😀' * rapiNoteRefTitleMax);
      // 100字ちょうど（UTF-16 では 200単位）は切らない。
      final exact = RapiNoteReference.tryParse({'noteId': 'n', 'title': '😀' * 100})!;
      expect(exact.title, '😀' * 100);
      // 単独のサロゲートが残っていない（壊れた UTF-16 ではない）。
      expect(utf8.decode(utf8.encode(title)), title);
      // 奇数位置で切れる混在（「あ」＋絵文字）でも分断しない。
      final mixed = RapiNoteReference.tryParse({'noteId': 'n', 'title': 'あ${'😀' * 100}'})!;
      expect(mixed.title, 'あ${'😀' * 99}');
    });

    test('カードの行は出典を持たない（カードの封筒は変えない）', () {
      final saved = encodeRapiMessage(
          RapiMessage(
            id: 1,
            role: RapiRole.assistant,
            answer: const AskAnswer(available: true, total: 0, rows: []),
            noteReferences: _refs,
          ),
          clientId: 'c1')!;
      expect(saved.kind, 'answer');
      expect((jsonDecode(saved.payload!) as Map).containsKey('text'), isFalse);
    });

    test('崩れた payload は出典なしで本文だけを出す（unsupported にしない・例外にしない）', () {
      final broken = [
        'not json',
        '[]',
        '{"v":2,"kind":"text","text":{"references":[{"noteId":"n"}]}}',
        '{"v":1,"kind":"answer","text":{"references":[{"noteId":"n"}]}}',
        '{"v":1,"kind":"text","text":"x"}',
        '{"v":1,"kind":"text","text":{"references":{"noteId":"n"}}}',
        '{"v":"1","kind":"text","text":{"references":[{"noteId":"n"}]}}',
      ];
      for (final p in broken) {
        final m = decodeSavedMessage(_textRow(p), id: 1);
        expect(m.text, '本文', reason: p);
        expect(m.unsupported, isFalse, reason: p);
        expect(m.noteReferences, isEmpty, reason: p);
      }
    });

    test('旧版の本文だけの行（payload なし）はそのまま読める', () {
      final m = decodeSavedMessage(_textRow(null), id: 1);
      expect(m.noteReferences, isEmpty);
      expect(m.unsupported, isFalse);
    });
  });
}
