import { RangeSetBuilder, StateEffect, StateField, Text } from '@codemirror/state';
import { Decoration, DecorationSet, EditorView } from '@codemirror/view';
import { ReviewComment } from '../../types/collab.types';

export const setCommentsEffect = StateEffect.define<ReviewComment[]>();
export const setActiveCommentEffect = StateEffect.define<string | null>();
export const setPendingSelectionEffect = StateEffect.define<{
  from: number;
  to: number;
  selectedText: string;
} | null>();

export interface CommentsFieldState {
  comments: ReviewComment[];
  activeId: string | null;
  pendingSelection: { from: number; to: number; selectedText: string } | null;
  decorations: DecorationSet;
}

export function buildCommentDecorations(
  comments: ReviewComment[],
  activeId: string | null,
  pendingSelection: { from: number; to: number; selectedText: string } | null | undefined,
  doc: Text
): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  const items: { from: number; to: number; deco: Decoration }[] = [];

  if (comments && comments.length > 0) {
    for (const comment of comments) {
      const from = Math.max(0, Math.min(comment.from, doc.length));
      const to = Math.max(from, Math.min(comment.to, doc.length));

      if (from < to) {
        const isActive = comment.id === activeId;
        const isResolved = comment.status === 'resolved';

        items.push({
          from,
          to,
          deco: Decoration.mark({
            class: `cm-comment-mark ${isActive ? 'cm-comment-mark-active' : isResolved ? 'cm-comment-mark-resolved' : 'cm-comment-mark-open'}`,
            attributes: {
              'data-comment-id': comment.id,
              title: `💬 ${comment.userName}: "${comment.content}"`,
            },
          }),
        });
      }
    }
  }

  if (pendingSelection && pendingSelection.from < pendingSelection.to) {
    const from = Math.max(0, Math.min(pendingSelection.from, doc.length));
    const to = Math.max(from, Math.min(pendingSelection.to, doc.length));
    if (from < to) {
      items.push({
        from,
        to,
        deco: Decoration.mark({
          class: 'cm-comment-mark cm-comment-mark-draft',
          attributes: {
            title: 'Novo comentário / sugestão sendo criado...',
          },
        }),
      });
    }
  }

  items.sort((a, b) => {
    if (a.from !== b.from) return a.from - b.from;
    return a.to - b.to;
  });

  for (const item of items) {
    builder.add(item.from, item.to, item.deco);
  }

  return builder.finish();
}

export const commentsField = StateField.define<CommentsFieldState>({
  create() {
    return {
      comments: [],
      activeId: null,
      pendingSelection: null,
      decorations: Decoration.none,
    };
  },
  update(state, tr) {
    let comments = state.comments;
    let activeId = state.activeId;
    let pendingSelection = state.pendingSelection;
    let shouldRebuild = false;
    let commentsReplaced = false;

    for (const effect of tr.effects) {
      if (effect.is(setCommentsEffect)) {
        const existingById = new Map(comments.map((c) => [c.id, c]));
        comments = effect.value.map((incoming) => {
          const existing = existingById.get(incoming.id);
          if (existing && existing.file === incoming.file) {
            return {
              ...incoming,
              from: existing.from,
              to: existing.to,
            };
          }
          return incoming;
        });
        commentsReplaced = true;
        shouldRebuild = true;
      }
      if (effect.is(setActiveCommentEffect)) {
        activeId = effect.value;
        shouldRebuild = true;
      }
      if (effect.is(setPendingSelectionEffect)) {
        pendingSelection = effect.value;
        shouldRebuild = true;
      }
    }

    if (tr.docChanged) {
      if (!commentsReplaced && comments.length > 0) {
        comments = comments.map((comment) => ({
          ...comment,
          from: tr.changes.mapPos(comment.from, 1),
          to: tr.changes.mapPos(comment.to, -1),
        }));
      }
      if (pendingSelection) {
        pendingSelection = {
          ...pendingSelection,
          from: tr.changes.mapPos(pendingSelection.from, 1),
          to: tr.changes.mapPos(pendingSelection.to, -1),
        };
      }
      shouldRebuild = true;
    }

    if (shouldRebuild) {
      return {
        comments,
        activeId,
        pendingSelection,
        decorations: buildCommentDecorations(comments, activeId, pendingSelection, tr.newDoc),
      };
    }

    return state;
  },
  provide: (f) => EditorView.decorations.from(f, (val) => val.decorations),
});
