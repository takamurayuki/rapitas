import 'dart:async';

import 'package:rapitas_mobile/models/note.dart';
import 'package:rapitas_mobile/models/note_organize.dart';
import 'package:rapitas_mobile/services/note_service.dart';

// ノート画面のテスト・画面キャプチャ用の、手元の一覧で動く NoteService。
// 中身はすべてダミーデータ（実在のノートではない）。

/// 手元の [notes] を読み書きし、書き込みを [calls] に記録する NoteService。
class FakeNoteService implements NoteService {
  final List<Note> notes;

  /// 呼び出しの記録（`draft:answer`、`save:id:title:content`、`link:id:taskId:themeName`、`delete:id`）
  final List<String> calls = [];

  /// [draftFromReply] が返す下書き（ダミー）。null なら回答をそのまま本文にした下書き
  NoteDraft? draft;

  bool failDraft = false;
  bool failSave = false;
  bool failLink = false;
  bool failDelete = false;

  FakeNoteService([List<Note>? notes]) : notes = notes ?? [];

  @override
  Future<List<Note>> getNotes({String? taskId}) async => [
        for (final n in notes)
          if (taskId == null || n.linkedTaskIds.contains(taskId)) n,
      ];

  @override
  Future<Note?> getNote(String id) async {
    for (final n in notes) {
      if (n.id == id) return n;
    }
    return null;
  }

  @override
  Future<NoteDraft> draftFromReply(String answer) async {
    calls.add('draft:$answer');
    if (failDraft) throw Exception('下書きエラー');
    return draft ?? NoteDraft(title: '【ダミー】生成タイトル', content: '$answer\n');
  }

  @override
  Future<Note> saveNote(String id, {String? title, String? content}) async {
    calls.add('save:$id:$title:$content');
    if (failSave) throw Exception('保存エラー');
    final index = notes.indexWhere((n) => n.id == id);
    final old = index < 0 ? null : notes[index];
    final saved = Note(
      id: id,
      title: title ?? old?.title ?? '',
      content: content ?? old?.content ?? '',
      isPinned: old?.isPinned ?? false,
      tags: old?.tags ?? const [],
      docType: old?.docType,
      updatedAt: DateTime(2026, 11, 13, 12),
      linkedTaskIds: old?.linkedTaskIds ?? const [],
    );
    if (index < 0) {
      notes.add(saved);
    } else {
      notes[index] = saved;
    }
    return saved;
  }

  @override
  Future<void> linkNote(String id, String taskId, {String? themeName}) async {
    calls.add('link:$id:$taskId:$themeName');
    if (failLink) throw Exception('紐づけエラー');
    final index = notes.indexWhere((n) => n.id == id);
    final n = notes[index];
    notes[index] = Note(
      id: n.id,
      title: n.title,
      content: n.content,
      isPinned: n.isPinned,
      tags: n.tags,
      docType: n.docType,
      updatedAt: n.updatedAt,
      linkedTaskIds: [...n.linkedTaskIds, taskId],
    );
  }

  @override
  Future<void> deleteNote(String id) async {
    calls.add('delete:$id');
    if (failDelete) throw Exception('サーバーエラー');
    notes.removeWhere((n) => n.id == id);
  }

  /// [organizeNotes] が返す結果（ダミー）。null なら移動0件
  OrganizeResult? organizeResult;

  /// [getLatestOrganizeRun] が返す前回の記録（ダミー）
  OrganizeRun? lastRun;

  /// true なら [organizeNotes] が「実行中（409）」で断る
  bool organizeBusy = false;

  /// 設定すると [organizeNotes] はこれが完了するまで応答しない（画面を離れた後の応答の再現）
  Completer<void>? organizeGate;

  /// 設定すると [organizeNotes] はこれを投げる（通信失敗などの再現）
  Object? organizeError;

  @override
  Future<OrganizeResult> organizeNotes() async {
    calls.add('organize');
    if (organizeGate != null) await organizeGate!.future;
    if (organizeBusy) throw OrganizeRunningException();
    if (organizeError != null) throw organizeError!;
    return organizeResult ?? const OrganizeResult(runId: 1, status: 'succeeded', moved: [], createdFolders: []);
  }

  @override
  Future<OrganizeRun?> getLatestOrganizeRun() async => lastRun;

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

/// 一覧・キャプチャ用のダミーのノート（サーバーの並び＝ピン留め優先・更新の新しい順）
List<Note> dummyNotes() => [
      Note(
        id: '1731400000001',
        title: '【ダミー】ノート機能 v1 の画面設計',
        content: '# 画面設計\n- 一覧はサーバーの並びのまま\n- 削除は横スワイプ\n\n```mermaid\ngraph TD; A-->B\n```',
        isPinned: true,
        tags: const ['設計', 'mobile'],
        docType: '設計書',
        updatedAt: DateTime(2026, 11, 13, 9, 30),
        linkedTaskIds: const ['101'],
        linkedTaskMeta: const {'101': NoteTaskMeta(themeName: 'ダミーテーマ', projectName: 'ダミー')},
      ),
      Note(
        id: '1731400000002',
        title: '【ダミー】定例の議事録',
        content: '## 決まったこと\n1. 資料セクションをタスク詳細に置く\n2. 編集はタイトルと本文だけ',
        docType: '議事録',
        updatedAt: DateTime(2026, 11, 12, 18, 5),
      ),
      Note(
        id: '1731400000003',
        title: '',
        content: '> タイトルの無いダミーのメモ\n本文だけのノート',
        docType: 'メモ',
        updatedAt: DateTime(2026, 11, 10, 8),
        linkedTaskIds: const ['101', '102'],
      ),
    ];
