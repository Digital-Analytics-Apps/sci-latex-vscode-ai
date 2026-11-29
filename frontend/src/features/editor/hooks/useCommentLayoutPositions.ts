import { useCallback, useEffect, useRef } from 'react';
import { EditorView } from '@codemirror/view';
import { ReviewComment } from '../types/collab.types';

export interface EditorLineLayoutInfo {
  commentLineTops: Record<string, { lineNumber: number; top: number }>;
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

export function useCommentLayoutPositions(
  viewRef: React.RefObject<EditorView | null>,
  comments: ReviewComment[],
  onLinePositionsChange?: (info: EditorLineLayoutInfo) => void
) {
  const commentsRef = useRef(comments);
  commentsRef.current = comments;

  const onChangeRef = useRef(onLinePositionsChange);
  onChangeRef.current = onLinePositionsChange;

  const debounceRef = useRef<ReturnType<typeof window.setTimeout> | null>(null);
  const rafRef = useRef<number | null>(null);
  const lastSentRef = useRef<{ scrollTop: number; topsKey: string }>({
    scrollTop: -1,
    topsKey: '',
  });

  const computeAndEmit = useCallback(() => {
    const view = viewRef.current;
    const cb = onChangeRef.current;
    const currentComments = commentsRef.current;
    if (!view || !cb || !currentComments || currentComments.length === 0) return;

    const tops: Record<string, { lineNumber: number; top: number }> = {};
    const scroller = view.scrollDOM;
    const scrollerRect = scroller.getBoundingClientRect();
    const doc = view.state.doc;

    for (const comment of currentComments) {
      const clampedPos = Math.max(0, Math.min(comment.from, doc.length));
      const line = doc.lineAt(clampedPos);
      const coords = view.coordsAtPos(line.from);
      if (coords) {
        const relativeTop = coords.top - scrollerRect.top + scroller.scrollTop;
        tops[comment.id] = {
          lineNumber: line.number,
          top: Math.max(0, relativeTop),
        };
      }
    }

    const topsKey = Object.entries(tops)
      .map(([id, val]) => `${id}:${val.lineNumber}:${Math.round(val.top)}`)
      .sort()
      .join('|');

    if (
      Math.abs(scroller.scrollTop - lastSentRef.current.scrollTop) > 2 ||
      topsKey !== lastSentRef.current.topsKey
    ) {
      lastSentRef.current = { scrollTop: scroller.scrollTop, topsKey };
      cb({
        commentLineTops: tops,
        scrollTop: scroller.scrollTop,
        scrollHeight: scroller.scrollHeight,
        clientHeight: scroller.clientHeight,
      });
    }
  }, [viewRef]);

  const scheduleUpdate = useCallback(() => {
    if (!onChangeRef.current || !commentsRef.current.length) return;
    if (debounceRef.current !== null) {
      window.clearTimeout(debounceRef.current);
    }
    debounceRef.current = window.setTimeout(() => {
      debounceRef.current = null;
      computeAndEmit();
    }, 150);
  }, [computeAndEmit]);

  const scheduleScrollUpdate = useCallback(() => {
    if (!onChangeRef.current || !commentsRef.current.length) return;
    if (rafRef.current !== null) return;
    rafRef.current = window.requestAnimationFrame(() => {
      rafRef.current = null;
      computeAndEmit();
    });
  }, [computeAndEmit]);

  useEffect(() => {
    return () => {
      if (debounceRef.current !== null) {
        window.clearTimeout(debounceRef.current);
      }
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
      }
    };
  }, []);

  return { scheduleUpdate, scheduleScrollUpdate };
}
