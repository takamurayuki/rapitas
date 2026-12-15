import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../config/note_paths.dart';
import '../../models/rapi_chat/rapi_chat_message.dart';
import '../../models/rapi_chat/rapi_note_reference.dart';
import '../../providers/service_providers.dart';
import 'rapi_reply_note_button.dart';

// ラピの返答の下に出す出典のチップ（nav78 設計 §2.5）。
//
// 示す事実は「この回答のときにラピへ渡したノート」なので、見出しは「回答時に渡したノート」とし、
// 「参照した」「使った」とは書かない（決定 C1）。チップを押すとノートを読み直し、見つかれば詳細
// （NotePaths.detailPath）を開く。削除済み・他のワークスペースのノートはサーバーが 404 を返す
// （NoteService.getNote が null）ので、チップを「参照できないノート」に変えて移らない。

/// 出典の見出し
const String rapiNoteRefsHeading = '回答時に渡したノート';

/// 開けなくなったノートのチップの文言
const String rapiNoteRefUnavailable = '参照できないノート';

/// 通信の失敗などで確かめられなかったときの文言（チップは「参照できない」にしない）
const String rapiNoteRefOpenFailed = 'ノートを開けませんでした';

const Color _muted = Color(0xFF6B7280);

/// 返答 [m] のカードの下部：出典のチップと「ノートに保存」。どちらも無ければ null。
///
/// @param m - ラピの返答
/// @returns 下部の部品。付けるものが無ければ null
Widget? rapiReplyFooter(RapiMessage m) {
  final save = rapiReplyNoteFooter(m);
  final refs = m.noteReferences;
  if (refs.isEmpty) return save;
  final chips = RapiNoteRefsView(key: ValueKey('rapi-note-refs-${m.id}'), references: refs);
  if (save == null) return chips;
  return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [chips, save]);
}

/// 「回答時に渡したノート」の見出しとチップの並び
class RapiNoteRefsView extends ConsumerStatefulWidget {
  final List<RapiNoteReference> references;

  const RapiNoteRefsView({super.key, required this.references});

  @override
  ConsumerState<RapiNoteRefsView> createState() => _RapiNoteRefsViewState();
}

class _RapiNoteRefsViewState extends ConsumerState<RapiNoteRefsView> {
  /// 開こうとして見つからなかったノート
  final Set<String> _unavailable = {};

  /// 確かめている途中のノート（二度押しで二重に読まない）
  final Set<String> _checking = {};

  Future<void> _open(RapiNoteReference r) async {
    if (_unavailable.contains(r.noteId) || _checking.contains(r.noteId)) return;
    final messenger = ScaffoldMessenger.maybeOf(context);
    // NOTE: 読み直しを待つ間に一覧が作り直されても遷移できるよう、ルーターは先に取っておく
    final router = GoRouter.maybeOf(context);
    setState(() => _checking.add(r.noteId));
    try {
      final note = await ref.read(noteServiceProvider).getNote(r.noteId);
      if (!mounted) return;
      if (note == null) {
        setState(() => _unavailable.add(r.noteId));
        return;
      }
      await router?.push(NotePaths.detailPath(r.noteId));
    } catch (_) {
      messenger?.showSnackBar(const SnackBar(content: Text(rapiNoteRefOpenFailed)));
    } finally {
      if (mounted) setState(() => _checking.remove(r.noteId));
    }
  }

  @override
  Widget build(BuildContext context) {
    final small = Theme.of(context).textTheme.labelMedium?.copyWith(fontSize: 12);
    return Padding(
      padding: const EdgeInsets.only(top: 8),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(rapiNoteRefsHeading, style: small?.copyWith(color: _muted)),
          const SizedBox(height: 4),
          Wrap(
            spacing: 6,
            runSpacing: 4,
            children: [
              for (final r in widget.references)
                _chip(r, small),
            ],
          ),
        ],
      ),
    );
  }

  Widget _chip(RapiNoteReference r, TextStyle? style) {
    final gone = _unavailable.contains(r.noteId);
    final title = r.title.trim().isEmpty ? '（無題のノート）' : r.title;
    return ActionChip(
      key: ValueKey('rapi-note-ref-${r.noteId}'),
      avatar: Icon(gone ? Icons.block : Icons.description_outlined, size: 14, color: _muted),
      label: Text(gone ? rapiNoteRefUnavailable : title,
          maxLines: 1, overflow: TextOverflow.ellipsis),
      labelStyle: style?.copyWith(color: gone ? _muted : null),
      visualDensity: VisualDensity.compact,
      materialTapTargetSize: MaterialTapTargetSize.shrinkWrap,
      tooltip: gone ? '$rapiNoteRefUnavailable（$title）' : title,
      onPressed: gone ? null : () => _open(r),
    );
  }
}
