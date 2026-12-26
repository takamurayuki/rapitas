import 'package:dio/dio.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rapitas_mobile/providers/rapi_chat_provider.dart';
import 'package:rapitas_mobile/providers/service_providers.dart';
import 'package:rapitas_mobile/services/api_client.dart';
import 'package:rapitas_mobile/services/assistant_service.dart';

// 状況カード（nav85 §6）：振り分けが status なら、送った文で POST /assistant/status を1回だけ呼び、
// 返った節をカードに入れる。取得の失敗は送信の失敗として扱う（watch と同じ）。

/// 通信せずに決まった応答を返し、送られた本文を記録する ApiClient
class _RecordingClient implements ApiClient {
  final Map<String, Object?> responses;
  final List<(String, Object?)> posts = [];

  _RecordingClient(this.responses);

  Response<T> _respond<T>(String path) {
    if (!responses.containsKey(path)) throw StateError('想定外のリクエスト: $path');
    final value = responses[path];
    if (value is DioException) throw value;
    return Response<T>(data: value as T?, statusCode: 200, requestOptions: RequestOptions(path: path));
  }

  int callsTo(String path) => posts.where((p) => p.$1 == path).length;

  @override
  Future<Response<T>> post<T>(String path,
      {dynamic data, Map<String, dynamic>? queryParameters, Duration? receiveTimeout}) async {
    posts.add((path, data));
    return _respond<T>(path);
  }

  @override
  Future<Response<T>> get<T>(String path,
          {Map<String, dynamic>? queryParameters, Duration? receiveTimeout}) async =>
      _respond<T>(path);

  @override
  Future<Response<T>> patch<T>(String path, {dynamic data}) async => _respond<T>(path);

  @override
  Future<Response<T>> put<T>(String path, {dynamic data}) async => _respond<T>(path);

  @override
  Future<Response<T>> delete<T>(String path) async => _respond<T>(path);

  @override
  void updateBaseUrl(String baseUrl) {}
}

const _statusBody = {
  'success': true,
  'focus': 'running',
  'taskId': null,
  'sections': [
    {
      'key': 'slots',
      'lines': ['テーマ「rapitas」（一時停止中）: 処理済み 2件'],
      'notes': ['サイクルログを読めませんでした（PR との重なりは未確認）'],
    },
    {
      'key': 'awaitingCi',
      'lines': ['取得に失敗しました'],
      'failed': true,
    },
  ],
  'checkedAt': '2026-12-26T03:00:00.000Z',
};

void main() {
  ProviderContainer containerFor(ApiClient client) {
    final container = ProviderContainer(overrides: [
      assistantServiceProvider.overrideWithValue(AssistantService(client)),
    ]);
    addTearDown(container.dispose);
    return container;
  }

  group('AssistantService', () {
    test('routeIntent は acceptsIntents に status だけを宣言する', () async {
      final client = _RecordingClient({'/assistant/route': {'routed': false}});
      await AssistantService(client).routeIntent('自動実行の状況は？', hasOpenTask: true);
      expect(client.posts.single.$2,
          {'text': '自動実行の状況は？', 'hasOpenTask': true, 'acceptsIntents': ['status']});
    });

    test('status は送った文を POST /assistant/status に渡し、節をそのまま読む', () async {
      final client = _RecordingClient({'/assistant/status': _statusBody});
      final a = await AssistantService(client).status('自動実行の状況は？');
      expect(client.posts.single.$1, '/assistant/status');
      expect(client.posts.single.$2, {'text': '自動実行の状況は？'});
      expect(a.focus, 'running');
      expect(a.taskId, isNull);
      expect(a.sections.map((s) => s.key), ['slots', 'awaitingCi']);
      expect(a.sections.first.lines, ['テーマ「rapitas」（一時停止中）: 処理済み 2件']);
      expect(a.sections.first.notes, ['サイクルログを読めませんでした（PR との重なりは未確認）']);
      expect(a.sections.last.failed, isTrue);
      expect(a.checkedAt, DateTime.utc(2026, 12, 26, 3));
    });

    test('応答が Map でなければ例外', () async {
      final client = _RecordingClient({'/assistant/status': 'oops'});
      await expectLater(
          AssistantService(client).status('a'), throwsA(isA<AssistantException>()));
    });

    // fix1（レビュー must-fix 3）：200 でも必須の項目が欠けた・型の違う応答は、空のカードにせず例外
    test('必須の項目が欠けた・型の違う応答は例外（空の取得成功にしない）', () async {
      Map<String, Object?> body(Map<String, Object?> change) => {..._statusBody, ...change};
      Map<String, Object?> without(String key) => Map.of(_statusBody)..remove(key);
      Map<String, Object?> section(Map<String, Object?> s) => body({
            'sections': [s]
          });
      for (final broken in <Object?>[
        <String, Object?>{},
        {'success': false, 'error': 'boom'},
        without('checkedAt'),
        without('sections'),
        without('focus'),
        body({'checkedAt': 'not a time'}),
        body({'checkedAt': 12}),
        body({'sections': <Object?>[]}),
        body({'sections': 'x'}),
        body({'taskId': '1600'}),
        body({
          'sections': ['x']
        }),
        section({'lines': <String>['a']}),
        section({'key': 'slots'}),
        section({'key': 'slots', 'lines': 'a'}),
        section({
          'key': 'slots',
          'lines': ['a', 1]
        }),
        section({'key': 'slots', 'lines': <String>['a'], 'notes': 'n'}),
        section({
          'key': 'slots',
          'lines': <String>['a'],
          'notes': [1]
        }),
        section({'key': 'slots', 'lines': <String>['a'], 'failed': 'yes'}),
      ]) {
        final client = _RecordingClient({'/assistant/status': broken});
        await expectLater(AssistantService(client).status('a'),
            throwsA(isA<AssistantException>()),
            reason: '$broken');
      }
    });
  });

  group('振り分けが status のとき', () {
    test('案内・カードを出し、/assistant/status は送った文で1回だけ呼ぶ', () async {
      final client = _RecordingClient({
        '/assistant/route': {'routed': true, 'intent': 'status', 'reason': '状況の確認'},
        '/assistant/status': _statusBody,
      });
      final container = containerFor(client);
      final notifier = container.read(rapiChatProvider.notifier)..setInput('自動実行の状況は？');

      await notifier.send();

      final state = container.read(rapiChatProvider);
      expect(client.callsTo('/assistant/status'), 1);
      expect(client.posts.last.$2, {'text': '自動実行の状況は？'});
      final user = state.messages.firstWhere((m) => m.role == RapiRole.user);
      expect(user.readAs, 'status');
      expect(rapiStampGlyphFor(user.readAs), '👀');
      expect(state.messages.any((m) => m.text.startsWith('状況の確認として受け取りました')), isTrue);
      final card = state.messages.last;
      expect(card.status!.phase, RapiStatusPhase.loaded);
      expect(card.status!.text, '自動実行の状況は？');
      expect(card.status!.answer!.sections, hasLength(2));
      // 古い状況を後の会話でモデルが今の事実として引き継がないよう、履歴には入れない
      expect(card.inHistory, isFalse);
      expect(state.input, isEmpty);
      expect(state.sending, isFalse);
    });

    test('取得に失敗したら、カードは失敗を出し、送信の失敗として文を欄に戻して印を外す', () async {
      final client = _RecordingClient({
        '/assistant/route': {'routed': true, 'intent': 'status'},
        '/assistant/status': DioException(
            requestOptions: RequestOptions(path: '/assistant/status'),
            type: DioExceptionType.connectionError),
      });
      final container = containerFor(client);
      final notifier = container.read(rapiChatProvider.notifier)..setInput('自動実行の状況は？');

      await notifier.send();

      final state = container.read(rapiChatProvider);
      expect(client.callsTo('/assistant/status'), 1);
      final user = state.messages.firstWhere((m) => m.role == RapiRole.user);
      expect(user.readAs, isNull);
      expect(user.inHistory, isFalse);
      expect(state.input, '自動実行の状況は？');
      expect(state.messages.last.text, rapiSendFailedText);
      final card = state.messages.firstWhere((m) => m.status != null).status!;
      expect(card.phase, RapiStatusPhase.failed);
      expect(card.answer, isNull);
    });

    test('壊れた応答（200 の {}）は取得の失敗として扱い、空のカードを出さない', () async {
      final client = _RecordingClient({
        '/assistant/route': {'routed': true, 'intent': 'status'},
        '/assistant/status': <String, Object?>{},
      });
      final container = containerFor(client);
      final notifier = container.read(rapiChatProvider.notifier)..setInput('自動実行の状況は？');

      await notifier.send();

      final state = container.read(rapiChatProvider);
      final card = state.messages.firstWhere((m) => m.status != null).status!;
      expect(card.phase, RapiStatusPhase.failed);
      expect(card.answer, isNull);
      expect(state.messages.firstWhere((m) => m.role == RapiRole.user).readAs, isNull);
      expect(state.input, '自動実行の状況は？');
      expect(state.messages.last.text, rapiSendFailedText);
    });

    test('同じ文を送り直すと、そのたびに新しいカードとして取り直す', () async {
      final client = _RecordingClient({
        '/assistant/route': {'routed': true, 'intent': 'status'},
        '/assistant/status': _statusBody,
      });
      final container = containerFor(client);
      final notifier = container.read(rapiChatProvider.notifier);

      notifier.setInput('自動実行の状況は？');
      await notifier.send();
      notifier.setInput('自動実行の状況は？');
      await notifier.send();

      expect(client.callsTo('/assistant/status'), 2);
      final cards = container.read(rapiChatProvider).messages.where((m) => m.status != null);
      expect(cards, hasLength(2));
    });

    test('後の会話の履歴に状況カードの中身は入らない', () async {
      final client = _RecordingClient({
        '/assistant/route': {'routed': true, 'intent': 'status'},
        '/assistant/status': _statusBody,
        '/copilot/chat': {'success': true, 'content': 'はい'},
      });
      final container = containerFor(client);
      final notifier = container.read(rapiChatProvider.notifier)..setInput('自動実行の状況は？');
      await notifier.send();

      client.responses['/assistant/route'] = {'routed': false};
      notifier.setInput('ありがとう');
      await notifier.send();

      final chat = client.posts.lastWhere((p) => p.$1 == '/copilot/chat').$2.toString();
      expect(chat, isNot(contains('処理済み')));
      expect(chat, isNot(contains('取得に失敗しました')));
    });
  });
}
