import 'package:dio/dio.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rapitas_mobile/providers/rapi_chat_provider.dart';
import 'package:rapitas_mobile/providers/service_providers.dart';
import 'package:rapitas_mobile/services/api_client.dart';

// 画面の断りの記録：作成前の「破棄」「やめる」は断り、作成後の下書きの消去は断りに数えない。

/// 送ったボディを記録し、パスごとに決まった応答を返す ApiClient。
class _Client implements ApiClient {
  final Map<String, Object> responses;
  final List<(String, dynamic)> sent = [];
  _Client(this.responses);

  Response<T> _respond<T>(String path, dynamic data) {
    sent.add((path, data));
    final value = responses[path];
    if (value == null) throw StateError('想定外のリクエスト: $path');
    return Response<T>(
        data: value as T?, statusCode: 200, requestOptions: RequestOptions(path: path));
  }

  @override
  Future<Response<T>> get<T>(String path,
          {Map<String, dynamic>? queryParameters, Duration? receiveTimeout}) async =>
      _respond<T>(path, null);
  @override
  Future<Response<T>> post<T>(String path,
          {dynamic data,
          Map<String, dynamic>? queryParameters,
          Duration? receiveTimeout}) async =>
      _respond<T>(path, data);
  @override
  Future<Response<T>> patch<T>(String path, {dynamic data}) async => _respond<T>(path, data);
  @override
  Future<Response<T>> put<T>(String path, {dynamic data}) async => _respond<T>(path, data);
  @override
  Future<Response<T>> delete<T>(String path) async => _respond<T>(path, null);
  @override
  void updateBaseUrl(String baseUrl) {}

  List<dynamic> outcomes() => [
        for (final s in sent)
          if (s.$1 == '/assistant/proposal-outcome') s.$2
      ];
}

const _draftBody = {
  'success': true,
  'draft': {
    'proposalId': 9,
    'title': '設定を直す',
    'themeId': 1,
    'acceptanceCriteria': ['A が動く'],
  },
};

const _roadmapBody = {
  'success': true,
  'available': true,
  'draft': {
    'proposalId': 4,
    'goal': '目標',
    'themeChoice': {'kind': 'none'},
    'projectChoice': {'kind': 'none'},
    'questions': [],
    'steps': [
      {'title': '一歩', 'description': '完了：できる'}
    ],
  },
};

void main() {
  late _Client client;
  late ProviderContainer container;

  void setUpWith(String intent) {
    client = _Client({
      '/assistant/route': {'routed': true, 'intent': intent, 'reason': ''},
      '/assistant/task-draft': _draftBody,
      '/assistant/task-create': {'success': true, 'id': 77},
      '/assistant/roadmap/draft': _roadmapBody,
      '/assistant/roadmap/commit': {
        'success': true,
        'themeId': null,
        'projectId': null,
        'taskIds': [101],
        'failedAfter': null,
      },
      '/assistant/proposal-outcome': {'success': true},
      '/tasks': <dynamic>[],
      '/themes': <dynamic>[],
    });
    container = ProviderContainer(overrides: [apiClientProvider.overrideWithValue(client)]);
    addTearDown(container.dispose);
  }

  RapiChatNotifier chat() => container.read(rapiChatProvider.notifier);
  Future<void> say() async {
    chat().setInput('設定を直す');
    await chat().send();
  }

  group('タスクの下書き', () {
    test('破棄は断りとして記録する', () async {
      setUpWith('create');
      await say();
      chat().discardDraft();
      await Future<void>.delayed(Duration.zero);
      expect(client.outcomes(), [
        {'proposalId': 9, 'outcome': 'declined'}
      ]);
    });

    test('作成後の消去は断りに数えず、採用を送る', () async {
      setUpWith('create');
      await say();
      await chat().createFromDraft();
      await Future<void>.delayed(Duration.zero);
      expect(container.read(rapiChatProvider).draft, isNull);
      expect(client.outcomes(), [
        {
          'proposalId': 9,
          'outcome': 'adopted',
          'taskIds': [77]
        }
      ]);
    });
  });

  group('計画', () {
    int cardId() =>
        container.read(rapiChatProvider).messages.lastWhere((m) => m.roadmap != null).id;

    test('作成前の「やめる」は断りとして記録する', () async {
      setUpWith('roadmap');
      await say();
      chat().cancelRoadmap(cardId());
      await Future<void>.delayed(Duration.zero);
      expect(client.outcomes(), [
        {'proposalId': 4, 'outcome': 'declined'}
      ]);
    });

    test('作成の成功で採用を送る（断りは送らない）', () async {
      setUpWith('roadmap');
      await say();
      await chat().commitRoadmap(cardId());
      await Future<void>.delayed(Duration.zero);
      expect(client.outcomes(), [
        {
          'proposalId': 4,
          'outcome': 'adopted',
          'taskIds': [101]
        }
      ]);
    });
  });
}
