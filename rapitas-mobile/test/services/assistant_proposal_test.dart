import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rapitas_mobile/services/api_client.dart';
import 'package:rapitas_mobile/services/assistant_service.dart';

// 提案の記録ID（draft.proposalId）の取り込みと、採否の通知の形。
// 形はバックエンド routes/ai/assistant-proposal-outcome.ts が正。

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
}

void main() {
  test('createDraft は draft.proposalId を取り込む', () async {
    final service = AssistantService(_Client({
      '/assistant/task-draft': {
        'success': true,
        'draft': {
          'proposalId': 9,
          'title': '設定を直す',
          'themeId': 1,
          'acceptanceCriteria': ['A が動く'],
        },
      },
    }));
    expect(proposalIdOf(await service.createDraft('直す')), 9);
  });

  test('記録IDが無い下書きは null（サーバーが記録できなかった）', () async {
    final service = AssistantService(_Client({
      '/assistant/task-draft': {
        'success': true,
        'draft': {'title': 'x', 'themeId': 1},
      },
    }));
    expect(proposalIdOf(await service.createDraft('直す')), isNull);
  });

  test('reportProposal は proposalId・outcome・taskIds を送る', () async {
    final client = _Client({
      '/assistant/proposal-outcome': {'success': true}
    });
    await AssistantService(client).reportProposal(9, 'adopted', taskIds: [77]);
    expect(client.sent.single.$1, '/assistant/proposal-outcome');
    expect(client.sent.single.$2, {
      'proposalId': 9,
      'outcome': 'adopted',
      'taskIds': [77]
    });
  });

  test('reportProposal は失敗しても投げない', () async {
    final client = _Client({}); // 想定外のパスは StateError
    await AssistantService(client).reportProposal(9, 'declined');
  });

  test('roadmapDraft も記録IDを取り込む', () async {
    final service = AssistantService(_Client({
      '/assistant/roadmap/draft': {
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
      },
    }));
    expect(proposalIdOf(await service.roadmapDraft('目標')), 4);
  });
}
