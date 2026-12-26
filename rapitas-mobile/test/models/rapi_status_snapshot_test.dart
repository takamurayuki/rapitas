import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:rapitas_mobile/models/rapi_chat/rapi_snapshot_decode.dart';
import 'package:rapitas_mobile/models/rapi_chat/rapi_snapshot_encode.dart';
import 'package:rapitas_mobile/models/rapi_chat/saved_message.dart';
import 'package:rapitas_mobile/providers/rapi_chat_provider.dart';

// 状況カードの保存と復元（nav85 §6）：取得できたカードだけを answer カードと同じ封筒で保存し、
// 復元したカードは保存時点の回答のまま（取り直さない）。振り分けの案内と確認の印も戻る。

RapiMessage _roundTrip(RapiMessage m) {
  final saved = encodeRapiMessage(m, clientId: 'c1', createdAt: DateTime.utc(2026, 12, 26))!;
  final parsed = SavedMessage.tryParse(jsonDecode(jsonEncode(saved.toJson())))!;
  return decodeSavedMessage(parsed, id: 9);
}

final _answer = RapiStatusAnswer(
  focus: 'task',
  taskId: 1600,
  sections: const [
    RapiStatusSection(key: 'task', lines: ['#1600 ログイン（状態: in-progress / 段階: in_progress）']),
    RapiStatusSection(
      key: 'hold',
      lines: ['保留の記録はありません'],
      notes: ['#1600 の依存先を読めませんでした'],
    ),
    RapiStatusSection(key: 'ci', lines: ['取得に失敗しました'], failed: true),
  ],
  checkedAt: DateTime.utc(2026, 12, 26, 3, 4, 5),
);

RapiMessage _card(RapiStatusCard card) =>
    RapiMessage(id: 1, role: RapiRole.assistant, status: card);

void main() {
  group('保存と復元', () {
    test('取得できたカードは節・注記・失敗・確認時刻ごと往復する', () {
      final m = _roundTrip(_card(RapiStatusCard(text: '1600 はなぜ止まっている？').loaded(_answer)));
      expect(m.archived, isTrue);
      expect(m.unsupported, isFalse);
      final card = m.status!;
      expect(card.phase, RapiStatusPhase.loaded);
      expect(card.text, '1600 はなぜ止まっている？');
      final a = card.answer!;
      expect(a.focus, 'task');
      expect(a.taskId, 1600);
      expect(a.checkedAt, DateTime.utc(2026, 12, 26, 3, 4, 5));
      expect(a.sections.map((s) => s.key), ['task', 'hold', 'ci']);
      expect(a.sections[1].notes, ['#1600 の依存先を読めませんでした']);
      expect(a.sections[2].failed, isTrue);
      expect(a.sections[0].lines, ['#1600 ログイン（状態: in-progress / 段階: in_progress）']);
    });

    test('封筒の kind は status で、履歴（inHistory）には入れない', () {
      final saved = encodeRapiMessage(
          _card(RapiStatusCard(text: 'a').loaded(_answer)), clientId: 'c1')!;
      expect(saved.kind, 'status');
      expect(saved.inHistory, isFalse);
      final env = jsonDecode(saved.payload!) as Map;
      expect(env['v'], rapiSnapshotVersion);
      expect(env['kind'], 'status');
      expect((env['status'] as Map)['text'], 'a');
    });

    test('取得中・全体の取得に失敗したカードは保存しない', () {
      expect(rapiShouldSave(_card(const RapiStatusCard(text: 'a'))), isFalse);
      expect(rapiShouldSave(_card(const RapiStatusCard(text: 'a').failed())), isFalse);
      expect(encodeRapiMessage(_card(const RapiStatusCard(text: 'a')), clientId: 'c1'), isNull);
    });

    test('上限を超えるカードは answer カードと同じく本文だけの行にする', () {
      final huge = RapiStatusAnswer(focus: 'questions', sections: [
        RapiStatusSection(key: 'questions', lines: ['あ' * (rapiSnapshotMaxBytes ~/ 3 + 10)]),
      ]);
      final saved = encodeRapiMessage(
          _card(RapiStatusCard(text: 'a').loaded(huge)), clientId: 'c1')!;
      expect(saved.kind, 'text');
      expect(saved.payload, isNull);
    });

    test('形の崩れた記録・新しすぎる記録は「表示できません」（例外にしない）', () {
      for (final payload in [
        '{broken',
        jsonEncode({'v': rapiSnapshotVersion + 1, 'kind': 'status', 'status': {}}),
        jsonEncode({'v': 1, 'kind': 'status', 'status': {'text': 'a'}}),
      ]) {
        final m = decodeSavedMessage(
            SavedMessage(clientId: 'c', role: 'assistant', kind: 'status', text: '', payload: payload),
            id: 1);
        expect(m.unsupported, isTrue, reason: payload);
        expect(m.status, isNull);
      }
    });

    // fix1（レビュー must-fix 3）：回答の必須の項目が欠けた・型の違う記録は、空のカードにせず unsupported
    test('回答の必須の項目が欠けた・型の違う記録は「表示できません」', () {
      final good = _answer.toJson();
      Map<String, Object?> section(Map<String, Object?> s) => {
            ...good,
            'sections': [s]
          };
      for (final answer in <Map<String, Object?>>[
        {},
        Map.of(good)..remove('checkedAt'),
        Map.of(good)..remove('sections'),
        {...good, 'checkedAt': 'yesterday'},
        {...good, 'sections': <Object?>[]},
        section({'key': 'task'}),
        section({
          'key': 'task',
          'lines': ['a'],
          'notes': 'n'
        }),
        section({
          'key': 'task',
          'lines': ['a', 2]
        }),
      ]) {
        final payload = jsonEncode({
          'v': rapiSnapshotVersion,
          'kind': 'status',
          'status': {'text': 'a', 'answer': answer},
        });
        final m = decodeSavedMessage(
            SavedMessage(clientId: 'c', role: 'assistant', kind: 'status', text: '', payload: payload),
            id: 1);
        expect(m.unsupported, isTrue, reason: '$answer');
        expect(m.status, isNull, reason: '$answer');
      }
    });

    // fix1（レビュー should-fix）：状況カードはモデルへの履歴に入れない（§6）。保存値が true でも false で戻す
    test('復元した状況カードは保存値によらず inHistory=false', () {
      final payload = encodeRapiMessage(
              _card(RapiStatusCard(text: 'a').loaded(_answer)), clientId: 'c1')!
          .payload;
      for (final p in [payload, '{broken']) {
        final m = decodeSavedMessage(
            SavedMessage(
                clientId: 'c',
                role: 'assistant',
                kind: 'status',
                text: '処理済み 2件',
                payload: p,
                inHistory: true),
            id: 1);
        expect(m.inHistory, isFalse, reason: p);
      }
      // 他の種類は従来どおり保存値のまま
      final text = decodeSavedMessage(
          const SavedMessage(
              clientId: 'c', role: 'assistant', kind: 'text', text: 'はい', inHistory: true),
          id: 2);
      expect(text.inHistory, isTrue);
    });
  });

  group('振り分けの案内と確認の印', () {
    test('status の字は 👀（見守りと同じ）', () {
      expect(rapiStampGlyphFor('status'), rapiStampWatching);
    });

    test('案内の名前は「状況の確認」で、記録の案内から意図に戻せる', () {
      expect(rapiRoutedLabels['status'], '状況の確認');
      expect(rapiIntentOfRoutingNote('状況の確認として受け取りました'), 'status');
      expect(rapiIntentOfRoutingNote('状況の確認として受け取りました — 状況の確認'), 'status');
    });

    test('記録の発言は、続く状況カードから status の印に戻る（案内が無くても）', () {
      final restored = rapiRestoreReadMarks([
        const RapiMessage(id: 1, role: RapiRole.user, text: '自動実行の状況は？', inHistory: true, archived: true),
        RapiMessage(
            id: 2,
            role: RapiRole.assistant,
            archived: true,
            status: RapiStatusCard(text: '自動実行の状況は？').loaded(_answer)),
      ]);
      expect(restored.first.readAs, 'status');
    });
  });
}
