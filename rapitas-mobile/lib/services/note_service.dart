import 'package:dio/dio.dart';
import 'api_client.dart';
import '../models/note.dart';
import '../models/note_organize.dart';

/// 保存前のノートの中身（POST /notes/draft-from-reply が返すタイトルと Markdown の本文）
class NoteDraft {
  final String title;

  /// Markdown の本文
  final String content;

  const NoteDraft({required this.title, required this.content});
}

/// ノート（資料）の API（rapitas-backend routes/memory/notes.routes.ts、prefix /notes）。
///
/// - GET /notes（任意で ?taskId=<数値>）→ {success, notes}。並びはサーバー側でピン留め優先・更新の新しい順
/// - GET /notes/:id → {success, note}。無ければ 404 {success:false, error:'note_not_found'}
///
/// - PUT /notes/:id → {success, note}。送ったフィールドだけを書く upsert（作成と更新を兼ねる）
/// - DELETE /notes/:id → {success}。紐づけもまとめて消える。無ければ 404
/// - POST /notes/:id/links {taskId(数値), meta?} → {success}。既にあれば meta を上書き
/// - POST /notes/organize → 自動フォルダ整理を今すぐ実行（nav78 §3.4）。実行中は 409 organize_running
/// - GET /notes/organize/runs → {success, run}。前回の自動整理（無ければ null）
/// - POST /notes/draft-from-reply {answer} → {success, title, content}。ラピの回答からノートの下書きを作るだけで、保存はしない。
///   answer が空なら 400、下書きを作れなければ 502
///
/// 一覧も詳細も保存の戻りも同じ形（linkedTaskIds / linkedTaskMeta を含む）なので、どれも [Note.fromJson] で読む。
class NoteService {
  final ApiClient _client;

  NoteService(this._client);

  /// ノートの id をパスに入れる形にする。id は呼び出し側が決めた文字列なので念のため符号化する
  static String notePath(String id) => '/notes/${Uri.encodeComponent(id)}';

  /// ノート一覧。[taskId] を渡すとそのタスクに紐づくノートだけを返す。
  ///
  /// @param taskId - タスクの id（バックエンドは文字列で受けて数値に直す）。null なら全件
  /// @returns サーバーの並び（ピン留め優先・更新の新しい順）のままのノート
  Future<List<Note>> getNotes({String? taskId}) async {
    final response = await _client.get(
      '/notes',
      queryParameters: taskId == null ? null : {'taskId': taskId},
    );
    final body = response.data;
    final list = body is Map ? body['notes'] : null;
    if (list is! List) return const [];
    return list
        .whereType<Map>()
        .map((e) => Note.fromJson(Map<String, dynamic>.from(e)))
        .toList();
  }

  /// ノート1件。消されたなど見つからないときは null（他の失敗はそのまま投げる）。
  ///
  /// @param id - ノートの id
  /// @returns ノート。404 なら null
  Future<Note?> getNote(String id) async {
    try {
      final response = await _client.get(notePath(id));
      final body = response.data;
      final note = body is Map ? body['note'] : null;
      if (note is! Map) return null;
      return Note.fromJson(Map<String, dynamic>.from(note));
    } on DioException catch (e) {
      if (e.response?.statusCode == 404) return null;
      rethrow;
    }
  }

  /// 新しいノートの id。デスクトップと同じく Date.now() 相当（ミリ秒）の文字列にする。
  ///
  /// NOTE: id はクライアントが決める（PUT /notes/:id）。サーバーで採番するとデスクトップの
  /// `/rapitas-note/{taskId}/{noteId}` 参照と形が揃わなくなるので、形はデスクトップに合わせる。
  ///
  /// @param now - 時刻（テスト用）。省略時は現在時刻
  /// @returns ノートの id
  static String newNoteId([DateTime? now]) => (now ?? DateTime.now()).millisecondsSinceEpoch.toString();

  /// ノートを保存する（無ければ作る）。null の引数は送らず、サーバー側の値をそのまま残す。
  ///
  /// v1 のモバイルはタイトルと本文だけを書く（種類・色・タグ・ピン留めは送らないので、
  /// デスクトップで付けた値が編集で消えない）。
  ///
  /// @param id - ノートの id（新規なら [newNoteId]）
  /// @param title - タイトル
  /// @param content - Markdown の本文
  /// @returns 保存後のノート
  /// @throws DioException 通信・サーバーの失敗
  Future<Note> saveNote(String id, {String? title, String? content}) async {
    final response = await _client.put(
      notePath(id),
      data: {
        if (title != null) 'title': title,
        if (content != null) 'content': content,
      },
    );
    final body = response.data;
    final note = body is Map ? body['note'] : null;
    if (note is! Map) throw StateError('ノートの保存結果を読めませんでした');
    return Note.fromJson(Map<String, dynamic>.from(note));
  }

  /// 下書きの生成は AI を呼ぶので、チャットと同じだけ待つ（assistant_service.dart と同じ 120 秒）
  static const Duration draftReceiveTimeout = Duration(seconds: 120);

  /// ラピの回答から、内容に合ったタイトルと文書として整えた本文を作ってもらう。保存はしない。
  ///
  /// NOTE: 質問文は送らない。ノートに残すのは回答だけ（ブリーフィング nav70）。
  ///
  /// @param answer - ラピの回答（Markdown のまま）
  /// @returns タイトルと本文
  /// @throws DioException 通信・サーバーの失敗（下書きを作れなかったときは 502）
  /// @throws StateError 応答にタイトルか本文が無い
  Future<NoteDraft> draftFromReply(String answer) async {
    final response = await _client.post(
      '/notes/draft-from-reply',
      data: {'answer': answer},
      receiveTimeout: draftReceiveTimeout,
    );
    final body = response.data;
    final title = body is Map ? body['title'] : null;
    final content = body is Map ? body['content'] : null;
    if (title is! String || content is! String || content.trim().isEmpty) {
      throw StateError('ノートの下書きを読めませんでした');
    }
    return NoteDraft(title: title, content: content);
  }

  /// ノートをタスクに紐づける。
  ///
  /// @param id - ノートの id
  /// @param taskId - タスクの id。バックエンドは数値で受けるので数値に直して送る
  /// @param themeName - 紐づけ時の表示用情報（テーマ名）。分からなければ送らない
  /// @throws FormatException taskId が数値でない
  /// @throws DioException 通信・サーバーの失敗（ノートが無ければ 404）
  Future<void> linkNote(String id, String taskId, {String? themeName}) async {
    await _client.post(
      '${notePath(id)}/links',
      data: {
        'taskId': int.parse(taskId),
        if (themeName != null && themeName.isNotEmpty) 'meta': {'themeName': themeName},
      },
    );
  }

  /// ノートを削除する（紐づけも消える）。既に無い（404）ときも消えたものとして扱う。
  ///
  /// @param id - ノートの id
  /// @throws DioException 404 以外の通信・サーバーの失敗
  Future<void> deleteNote(String id) async {
    try {
      await _client.delete(notePath(id));
    } on DioException catch (e) {
      // 別の端末で先に消されていた。一覧から外せばよいので失敗にしない
      if (e.response?.statusCode == 404) return;
      rethrow;
    }
  }

  /// 整理はノートの数だけ時間がかかりうるので、受信の待ち時間を通常より長くする
  static const organizeReceiveTimeout = Duration(minutes: 3);

  /// ノートを自動でフォルダに整理する（このワークスペース）。
  ///
  /// @returns 移動したノート・作ったフォルダ・残りの件数
  /// @throws OrganizeRunningException 同じワークスペースの整理が実行中（409）
  /// @throws DioException そのほかの通信・サーバーの失敗
  Future<OrganizeResult> organizeNotes() async {
    try {
      final response = await _client.post('/notes/organize', receiveTimeout: organizeReceiveTimeout);
      final body = response.data;
      return OrganizeResult.fromJson(body is Map ? Map<String, dynamic>.from(body) : const {});
    } on DioException catch (e) {
      final body = e.response?.data;
      if (e.response?.statusCode == 409 && body is Map && body['error'] == 'organize_running') {
        throw OrganizeRunningException();
      }
      rethrow;
    }
  }

  /// 前回の自動整理。まだ一度も無ければ null。
  ///
  /// @returns 最新の実行の記録
  Future<OrganizeRun?> getLatestOrganizeRun() async {
    final response = await _client.get('/notes/organize/runs');
    final body = response.data;
    final run = body is Map ? body['run'] : null;
    return run is Map ? OrganizeRun.fromJson(Map<String, dynamic>.from(run)) : null;
  }
}
