import { autocompletion, closeBrackets } from '@codemirror/autocomplete';
import { getSyncedVersion, receiveUpdates, sendableUpdates, Update } from '@codemirror/collab';
import { defaultHighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { Diagnostic, forceLinting, linter, lintGutter } from '@codemirror/lint';
import { openSearchPanel } from '@codemirror/search';
import { ChangeSet, EditorState, Extension, Text, Transaction } from '@codemirror/state';
import { EditorView, ViewUpdate } from '@codemirror/view';
import Box from '@mui/material/Box';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { DEFAULT_SETTINGS, EditorSettings } from '../../../types/settings';
import {
  ackCollabPushEffect,
  rebaseUnconfirmedOverContent,
  syncedDocField,
  syncedUpdatesAppliedEffect,
} from '../extensions/collab/collabExtension';
import {
  setActiveCommentEffect,
  setCommentsEffect,
} from '../extensions/comments/commentsExtension';
import {
  autoCloseBracketsCompart,
  autocompleteCompart,
  editorConfigCompart,
  getEditorConfigExtension,
  getSpellcheckExtension,
  grammarLinterCompart,
  linterCompart,
  phrasesCompart,
  readOnlyCompart,
  spellcheckCompart,
  themeCompart,
  wordWrapCompart,
} from '../extensions/config/editorCompartments';
import { createEditorExtensions } from '../extensions/config/createEditorExtensions';
import { lowPriorityKeymap } from '../extensions/config/editorKeymaps';
import { getEditorPhrasesExtension } from '../extensions/config/editorPhrases';
import { setRemoteCursorsEffect } from '../extensions/cursors/remoteCursorsExtension';
import {
  getHistoryStatus,
  type HistoryStatus,
  triggerRedo,
  triggerUndo,
} from '../extensions/history/historyExtension';
import {
  createBibHoverTooltip,
  createLatexCompletionSource,
} from '../extensions/latex/latexAutocomplete';
import { createLatexLinterSource } from '../extensions/latex/latexLinter';
import {
  codeMirrorDarkSyntaxHighlighting,
  codeMirrorDarkTheme,
  codeMirrorLightTheme,
} from '../extensions/theme/editorThemes';
import {
  EditorLineLayoutInfo,
  useCommentLayoutPositions,
} from '../hooks/useCommentLayoutPositions';
import { checkGrammarAndSpelling, prepareLatexForLint } from '../services/languagetool.service';
import { CollabUpdateJSON, RemoteCursor, ReviewComment, SaveStatus } from '../types/collab.types';
import { EditorCommentDialog, SelectionPopupData } from './EditorCommentDialog';
import { EditorStatusBar } from './EditorStatusBar';

export type { EditorLineLayoutInfo };

export interface CollabUpdatesBatch {
  file: string;
  fromVersion: number;
  version: number;
  epoch: string;
  updates: CollabUpdateJSON[];
}

export interface ResyncFileOptions {
  clearAll?: boolean;
  preserveUnconfirmed?: boolean;
}

export interface CodeMirrorEditorProps {
  content: string;
  saveStatus: SaveStatus;
  lastSavedAt: string | null;
  remoteCursors: RemoteCursor[];
  activeEditor: { userName: string; color: string; action: string } | null;
  currentUserColor?: string;
  currentUserName?: string;
  theme?: 'dark' | 'light';
  bibContent?: string;
  compileError?: string | null;
  settings?: EditorSettings;
  comments?: ReviewComment[];
  activeCommentId?: string | null;
  onLinePositionsChange?: (info: EditorLineLayoutInfo) => void;
  externalScrollTop?: number;
  onSelectComment?: (commentId: string | null) => void;
  onRequestAddComment?: (from: number, to: number, selectedText: string, content?: string) => void;
  onCursorMove: (position: number, selectionStart?: number, selectionEnd?: number) => void;
  activeFile?: string;
  collabVersion?: number;
  collabEpoch?: string;
  isConnected?: boolean;
  onPushCollabUpdates?: (
    file: string,
    version: number,
    updates: CollabUpdateJSON[],
    epoch?: string
  ) => boolean;
  onPullUpdates?: (file: string, version: number, epoch?: string) => boolean;
  onRequestReconcile?: (file?: string) => void;
  onDocContentChange?: (content: string) => void;
  onHistoryChange?: (status: HistoryStatus) => void;
  onRegisterActions?: (
    actions: {
      undo: () => boolean;
      redo: () => boolean;
      openSearch: () => boolean;
      insertSnippet: (snippet: string) => boolean;
      getSyncedVersions: () => Record<string, number>;
    } | null
  ) => void;
  onRegisterCollabUpdatesListener?: (
    listener: ((batch: CollabUpdatesBatch) => void) | null
  ) => void;
  onRegisterResyncListener?: (
    listener:
      ((file: string, content: string, version: number, options?: ResyncFileOptions) => void) | null
  ) => void;
  onBackgroundFileContentChange?: (file: string, content: string) => void;
  readOnly?: boolean;
}

export function CodeMirrorEditor({
  content,
  saveStatus,
  lastSavedAt,
  remoteCursors,
  activeEditor,
  currentUserColor,
  currentUserName = 'Você',
  theme = 'dark',
  bibContent = '',
  compileError = null,
  settings = DEFAULT_SETTINGS,
  comments = [],
  activeCommentId = null,
  onLinePositionsChange,
  externalScrollTop,
  onSelectComment,
  onRequestAddComment,
  onCursorMove,
  activeFile = '',
  collabVersion = 0,
  collabEpoch,
  isConnected = false,
  onPushCollabUpdates,
  onPullUpdates,
  onRequestReconcile,
  onDocContentChange,
  onHistoryChange,
  onRegisterActions,
  onRegisterCollabUpdatesListener,
  onRegisterResyncListener,
  onBackgroundFileContentChange,
  readOnly = false,
}: CodeMirrorEditorProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const fileStatesRef = useRef<Map<string, EditorState>>(new Map());
  const unconfirmedStashRef = useRef<
    Map<string, { oldSyncedDoc: Text; pending: readonly Update[] }>
  >(new Map());
  const prevActiveFileRef = useRef<string>(activeFile);

  const bibContentRef = useRef<string>(bibContent);
  bibContentRef.current = bibContent;
  const compileErrorRef = useRef<string | null>(compileError);
  compileErrorRef.current = compileError;
  const onSelectCommentRef = useRef(onSelectComment);
  onSelectCommentRef.current = onSelectComment;
  const activeFileRef = useRef<string>(activeFile);
  activeFileRef.current = activeFile;
  const collabEpochRef = useRef<string | undefined>(collabEpoch);
  collabEpochRef.current = collabEpoch;
  const isConnectedRef = useRef<boolean>(isConnected);
  isConnectedRef.current = isConnected;
  const onPushCollabUpdatesRef = useRef(onPushCollabUpdates);
  onPushCollabUpdatesRef.current = onPushCollabUpdates;
  const onPullUpdatesRef = useRef(onPullUpdates);
  onPullUpdatesRef.current = onPullUpdates;
  const onRequestReconcileRef = useRef(onRequestReconcile);
  onRequestReconcileRef.current = onRequestReconcile;
  const onDocContentChangeRef = useRef(onDocContentChange);
  onDocContentChangeRef.current = onDocContentChange;
  const onBackgroundFileContentChangeRef = useRef(onBackgroundFileContentChange);
  onBackgroundFileContentChangeRef.current = onBackgroundFileContentChange;
  const onHistoryChangeRef = useRef(onHistoryChange);
  onHistoryChangeRef.current = onHistoryChange;
  const onRegisterActionsRef = useRef(onRegisterActions);
  onRegisterActionsRef.current = onRegisterActions;
  const onCursorMoveRef = useRef(onCursorMove);
  onCursorMoveRef.current = onCursorMove;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;
  const commentsRef = useRef(comments);
  commentsRef.current = comments;
  const remoteCursorsRef = useRef(remoteCursors);
  remoteCursorsRef.current = remoteCursors;

  const [selectionPopup, setSelectionPopup] = useState<SelectionPopupData | null>(null);
  const [isInlineBoxOpen, setIsInlineBoxOpen] = useState<boolean>(false);
  const [inlineCommentInput, setInlineCommentInput] = useState<string>('');
  const [grammarError, setGrammarError] = useState<string | null>(null);
  const isInlineBoxOpenRef = useRef(isInlineBoxOpen);
  isInlineBoxOpenRef.current = isInlineBoxOpen;

  const isMouseDownRef = useRef(false);
  const isProgrammaticSelectionRef = useRef(false);
  const lastScrolledCommentIdRef = useRef<string | null>(null);
  const docChangeNotifyTimerRef = useRef<ReturnType<typeof window.setTimeout> | null>(null);
  const grammarAbortRef = useRef<AbortController | null>(null);
  const lastGrammarResultRef = useRef<{ cacheKey: string; diagnostics: Diagnostic[] } | null>(null);

  const { scheduleUpdate: updateLinePositions, scheduleScrollUpdate } = useCommentLayoutPositions(
    viewRef,
    comments,
    onLinePositionsChange
  );
  const updateLinePositionsRef = useRef(updateLinePositions);
  updateLinePositionsRef.current = updateLinePositions;

  const latexCompletionSource = useMemo(
    () => createLatexCompletionSource(() => bibContentRef.current),
    []
  );
  const bibHoverTooltip = useMemo(() => createBibHoverTooltip(() => bibContentRef.current), []);
  const latexLinterSource = useMemo(() => {
    const baseLinter = createLatexLinterSource(() => compileErrorRef.current);
    return (view: EditorView) => {
      const currentFile = activeFileRef.current;
      if (currentFile && !currentFile.endsWith('.tex')) return [];
      return baseLinter(view);
    };
  }, []);

  const grammarLinterSource = useCallback(
    async (view: EditorView): Promise<Diagnostic[]> => {
      const currentSettings = settingsRef.current;
      if (!currentSettings.spellcheck || !isConnectedRef.current || readOnlyRef.current) {
        grammarAbortRef.current?.abort();
        setGrammarError(null);
        return [];
      }
      const currentFile = activeFileRef.current;
      if (currentFile && !currentFile.endsWith('.tex')) {
        grammarAbortRef.current?.abort();
        setGrammarError(null);
        return [];
      }
      const text = view.state.doc.toString();
      if (!text.trim()) {
        grammarAbortRef.current?.abort();
        lastGrammarResultRef.current = null;
        setGrammarError(null);
        return [];
      }

      const spellLang = currentSettings.spellcheckLanguage || 'pt-BR';
      const maskedText = prepareLatexForLint(text);
      if (!maskedText.trim()) {
        lastGrammarResultRef.current = null;
        setGrammarError(null);
        return [];
      }

      const cacheKey = `${currentFile}\0${spellLang}\0${maskedText}`;
      if (lastGrammarResultRef.current?.cacheKey === cacheKey) {
        return lastGrammarResultRef.current.diagnostics;
      }

      grammarAbortRef.current?.abort();
      const controller = new AbortController();
      grammarAbortRef.current = controller;

      try {
        const matches = await checkGrammarAndSpelling(text, spellLang, {
          signal: controller.signal,
        });

        if (controller.signal.aborted) {
          return lastGrammarResultRef.current?.diagnostics ?? [];
        }

        setGrammarError(null);
        const docLength = view.state.doc.length;

        const diagnostics = matches.map((match): Diagnostic => {
          const from = Math.min(match.offset, docLength);
          const to = Math.min(match.offset + match.length, docLength);
          const isSpelling = match.rule?.issueType === 'misspelling';
          const severity: 'error' | 'warning' = isSpelling ? 'error' : 'warning';

          return {
            from,
            to,
            severity,
            message: match.message,
            actions: match.replacements.slice(0, 3).map((rep) => ({
              name: `Substituir por "${rep.value}"`,
              apply(targetView, actionFrom, actionTo) {
                targetView.dispatch({
                  changes: { from: actionFrom, to: actionTo, insert: rep.value },
                });
              },
            })),
          };
        });

        lastGrammarResultRef.current = { cacheKey, diagnostics };
        return diagnostics;
      } catch (err: unknown) {
        if (controller.signal.aborted) {
          return lastGrammarResultRef.current?.diagnostics ?? [];
        }
        const message =
          err instanceof Error ? err.message : 'Falha ao consultar o serviço LanguageTool';
        console.error('[LanguageTool] Falha na verificação gramatical:', err);
        setGrammarError(message);
        return [];
      } finally {
        if (grammarAbortRef.current === controller) {
          grammarAbortRef.current = null;
        }
      }
    },
    [setGrammarError]
  );

  const handleViewUpdate = useCallback(
    (update: ViewUpdate) => {
      const isRemote = update.transactions.some((tr) => tr.annotation(Transaction.remote));

      if (update.selectionSet && !isRemote) {
        const main = update.state.selection.main;
        const start = Math.min(main.anchor, main.head);
        const end = Math.max(main.anchor, main.head);
        onCursorMoveRef.current(
          main.head,
          start !== end ? start : undefined,
          start !== end ? end : undefined
        );

        if (start === end && !isInlineBoxOpenRef.current) {
          setSelectionPopup(null);
        }
      }

      if (update.docChanged || update.selectionSet) {
        onHistoryChangeRef.current?.(getHistoryStatus(update.state));
      }

      if (update.docChanged) {
        grammarAbortRef.current?.abort();
        updateLinePositionsRef.current();
        if (onDocContentChangeRef.current) {
          if (docChangeNotifyTimerRef.current !== null) {
            window.clearTimeout(docChangeNotifyTimerRef.current);
          }
          docChangeNotifyTimerRef.current = window.setTimeout(() => {
            docChangeNotifyTimerRef.current = null;
            if (viewRef.current) {
              onDocContentChangeRef.current?.(viewRef.current.state.doc.toString());
            }
          }, 250);
        }
      }
    },
    [setSelectionPopup]
  );

  const buildExtensionsForFile = useCallback(
    (startVersion: number): Extension[] =>
      createEditorExtensions({
        startVersion,
        theme: themeRef.current,
        settings: settingsRef.current,
        readOnly: readOnlyRef.current,
        collabSyncConfig: {
          onPush: (file, ver, updates, epoch) =>
            onPushCollabUpdatesRef.current?.(file, ver, updates, epoch) ?? false,
          isConnected: () => isConnectedRef.current,
          getActiveFile: () => activeFileRef.current,
          getCollabEpoch: () => collabEpochRef.current,
        },
        latexCompletionSource,
        bibHoverTooltip,
        latexLinterSource,
        grammarLinterSource,
        onCommentMarkClick: (commentId) => onSelectCommentRef.current?.(commentId),
        onUpdate: handleViewUpdate,
      }),
    [
      bibHoverTooltip,
      grammarLinterSource,
      handleViewUpdate,
      latexCompletionSource,
      latexLinterSource,
    ]
  );

  // Montagem única do EditorView por documento (não desmonta ao trocar de aba)
  useEffect(() => {
    if (!containerRef.current) return;

    const initialExtensions = buildExtensionsForFile(collabVersion || 0);
    const initialState = EditorState.create({
      doc: content,
      extensions: initialExtensions,
    });

    if (activeFile) {
      fileStatesRef.current.set(activeFile, initialState);
      prevActiveFileRef.current = activeFile;
    }

    const view = new EditorView({
      state: initialState,
      parent: containerRef.current,
    });

    viewRef.current = view;
    onHistoryChangeRef.current?.(getHistoryStatus(view.state));
    onRegisterActionsRef.current?.({
      undo: () => (viewRef.current ? triggerUndo(viewRef.current) : false),
      redo: () => (viewRef.current ? triggerRedo(viewRef.current) : false),
      openSearch: () => {
        const currentView = viewRef.current;
        if (!currentView) return false;
        currentView.focus();
        return openSearchPanel(currentView);
      },
      insertSnippet: (snippet: string) => {
        const currentView = viewRef.current;
        if (!currentView) return false;
        const docText = currentView.state.doc.toString();
        const endDocIdx = docText.indexOf('\\end{document}');
        const pos = endDocIdx !== -1 ? endDocIdx : currentView.state.doc.length;
        currentView.dispatch({
          changes: { from: pos, insert: `\n${snippet}\n` },
        });
        return true;
      },
      getSyncedVersions: () => {
        const versions: Record<string, number> = {};
        if (viewRef.current && activeFileRef.current) {
          fileStatesRef.current.set(activeFileRef.current, viewRef.current.state);
        }
        for (const [filePath, fileState] of fileStatesRef.current.entries()) {
          versions[filePath] = getSyncedVersion(fileState);
        }
        return versions;
      },
    });

    const handleMouseDown = () => {
      isMouseDownRef.current = true;
      if (!isInlineBoxOpenRef.current) {
        setSelectionPopup(null);
      }
    };

    const handleMouseUp = () => {
      if (!isMouseDownRef.current) return;
      isMouseDownRef.current = false;

      window.setTimeout(() => {
        const currentView = viewRef.current;
        if (!currentView || isProgrammaticSelectionRef.current) return;

        const main = currentView.state.selection.main;
        const start = Math.min(main.anchor, main.head);
        const end = Math.max(main.anchor, main.head);

        if (start < end) {
          const selText = currentView.state.sliceDoc(start, end).trim();
          if (selText.length > 0) {
            const headCoords = currentView.coordsAtPos(end);
            const containerRect = containerRef.current?.getBoundingClientRect();
            if (headCoords && containerRect) {
              const top = Math.max(8, headCoords.bottom - containerRect.top + 6);
              const left = Math.max(
                12,
                Math.min(headCoords.left - containerRect.left - 40, containerRect.width - 320)
              );
              setSelectionPopup({
                from: start,
                to: end,
                text: selText,
                top,
                left,
              });
              setIsInlineBoxOpen(false);
            }
          } else if (!isInlineBoxOpenRef.current) {
            setSelectionPopup(null);
          }
        } else if (!isInlineBoxOpenRef.current) {
          setSelectionPopup(null);
        }
      }, 20);
    };

    const dom = view.dom;
    const scroller = view.scrollDOM;
    dom.addEventListener('mousedown', handleMouseDown);
    window.addEventListener('mouseup', handleMouseUp);
    scroller.addEventListener('scroll', scheduleScrollUpdate, { passive: true });

    const statesMap = fileStatesRef.current;
    const stashMap = unconfirmedStashRef.current;
    return () => {
      grammarAbortRef.current?.abort();
      if (docChangeNotifyTimerRef.current !== null) {
        window.clearTimeout(docChangeNotifyTimerRef.current);
      }
      onRegisterActionsRef.current?.(null);
      dom.removeEventListener('mousedown', handleMouseDown);
      window.removeEventListener('mouseup', handleMouseUp);
      scroller.removeEventListener('scroll', scheduleScrollUpdate);
      statesMap.clear();
      stashMap.clear();
      view.destroy();
      viewRef.current = null;
    };
    // EditorView montado uma única vez por documento; trocas de aba usam view.setState()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const syncDynamicCompartments = useCallback((view: EditorView) => {
    view.dispatch({
      effects: [
        themeCompart.reconfigure(
          themeRef.current === 'light'
            ? [codeMirrorLightTheme, syntaxHighlighting(defaultHighlightStyle, { fallback: true })]
            : [codeMirrorDarkTheme, codeMirrorDarkSyntaxHighlighting]
        ),
        readOnlyCompart.reconfigure(EditorState.readOnly.of(Boolean(readOnlyRef.current))),
        setCommentsEffect.of(commentsRef.current),
        setRemoteCursorsEffect.of(remoteCursorsRef.current),
      ],
    });
  }, []);

  const applyStashedUnconfirmed = useCallback(
    (view: EditorView, fileKey: string, baseContent: string) => {
      const stashed = unconfirmedStashRef.current.get(fileKey);
      if (!stashed) return;
      unconfirmedStashRef.current.delete(fileKey);
      const rebased = rebaseUnconfirmedOverContent(
        stashed.oldSyncedDoc,
        stashed.pending,
        baseContent
      );
      if (rebased && !rebased.empty) {
        view.dispatch({ changes: rebased });
        fileStatesRef.current.set(fileKey, view.state);
      }
    },
    []
  );

  // Troca de abas sem desmontar o EditorView: preserva collabField, unconfirmed e historyField
  useEffect(() => {
    const view = viewRef.current;
    if (!view || !activeFile) return;
    if (prevActiveFileRef.current === activeFile) return;

    if (prevActiveFileRef.current) {
      fileStatesRef.current.set(prevActiveFileRef.current, view.state);
    }

    let nextState = fileStatesRef.current.get(activeFile);
    if (!nextState) {
      nextState = EditorState.create({
        doc: content,
        extensions: buildExtensionsForFile(collabVersion || 0),
      });
      fileStatesRef.current.set(activeFile, nextState);
    }

    prevActiveFileRef.current = activeFile;
    view.setState(nextState);
    syncDynamicCompartments(view);
    applyStashedUnconfirmed(view, activeFile, nextState.doc.toString());
    onHistoryChangeRef.current?.(getHistoryStatus(view.state));
    updateLinePositionsRef.current();
  }, [
    activeFile,
    applyStashedUnconfirmed,
    buildExtensionsForFile,
    collabVersion,
    content,
    syncDynamicCompartments,
  ]);

  // Se uma aba secundária estava carregando conteúdo assíncrono na 1ª abertura e ainda não tinha edições
  useEffect(() => {
    const view = viewRef.current;
    if (!view || !activeFile) return;
    const currentState = view.state;
    const syncedVer = getSyncedVersion(currentState);
    if (
      syncedVer === 0 &&
      currentState.doc.length === 0 &&
      content.length > 0 &&
      sendableUpdates(currentState).length === 0
    ) {
      const hydrated = EditorState.create({
        doc: content,
        extensions: buildExtensionsForFile(collabVersion || 0),
      });
      fileStatesRef.current.set(activeFile, hydrated);
      view.setState(hydrated);
      syncDynamicCompartments(view);
      applyStashedUnconfirmed(view, activeFile, content);
      onHistoryChangeRef.current?.(getHistoryStatus(view.state));
    }
  }, [
    activeFile,
    applyStashedUnconfirmed,
    buildExtensionsForFile,
    collabVersion,
    content,
    syncDynamicCompartments,
  ]);

  // Ao reconectar (isConnected volta a true), drena eventuais unconfirmed pendentes
  useEffect(() => {
    const view = viewRef.current;
    if (isConnected && view) {
      view.dispatch({ effects: ackCollabPushEffect.of(undefined) });
    }
  }, [isConnected]);

  // Reconfigura tema dinamicamente
  useEffect(() => {
    if (viewRef.current) {
      viewRef.current.dispatch({
        effects: themeCompart.reconfigure(
          theme === 'light'
            ? [codeMirrorLightTheme, syntaxHighlighting(defaultHighlightStyle, { fallback: true })]
            : [codeMirrorDarkTheme, codeMirrorDarkSyntaxHighlighting]
        ),
      });
    }
  }, [theme]);

  // Reconfigura extensões de preferências
  useEffect(() => {
    if (!viewRef.current || !settings) return;
    viewRef.current.dispatch({
      effects: [
        wordWrapCompart.reconfigure(settings.wordWrap ? EditorView.lineWrapping : []),
        autoCloseBracketsCompart.reconfigure(settings.autoCloseBrackets ? closeBrackets() : []),
        autocompleteCompart.reconfigure(
          settings.autoComplete
            ? autocompletion({
                override: [latexCompletionSource],
                defaultKeymap: true,
              })
            : []
        ),
        linterCompart.reconfigure(
          settings.codeCheck
            ? [lintGutter(), linter(latexLinterSource), lowPriorityKeymap]
            : settings.spellcheck
              ? [lintGutter(), lowPriorityKeymap]
              : []
        ),
        grammarLinterCompart.reconfigure(
          settings.spellcheck ? [linter(grammarLinterSource, { delay: 2500 })] : []
        ),
        spellcheckCompart.reconfigure(
          getSpellcheckExtension(settings.spellcheck, settings.spellcheckLanguage)
        ),
        editorConfigCompart.reconfigure(
          getEditorConfigExtension(
            settings.fontSize,
            settings.lineHeight,
            settings.nonBlinkingCursor
          )
        ),
        phrasesCompart.reconfigure(getEditorPhrasesExtension(settings.uiLanguage)),
      ],
    });
  }, [settings, latexCompletionSource, latexLinterSource, grammarLinterSource]);

  useEffect(() => {
    if (!viewRef.current) return;
    viewRef.current.dispatch({
      effects: readOnlyCompart.reconfigure(EditorState.readOnly.of(Boolean(readOnly))),
    });
  }, [readOnly]);

  useEffect(() => {
    if (viewRef.current) {
      viewRef.current.dispatch({
        effects: setRemoteCursorsEffect.of(remoteCursors),
      });
    }
  }, [remoteCursors]);

  useEffect(() => {
    if (viewRef.current) {
      forceLinting(viewRef.current);
    }
  }, [compileError]);

  useEffect(() => {
    if (viewRef.current) {
      viewRef.current.dispatch({
        effects: setCommentsEffect.of(comments),
      });
      updateLinePositionsRef.current();
    }
  }, [comments]);

  useEffect(() => {
    if (!viewRef.current) return;
    viewRef.current.dispatch({
      effects: setActiveCommentEffect.of(activeCommentId || null),
    });
    if (activeCommentId && activeCommentId !== lastScrolledCommentIdRef.current) {
      lastScrolledCommentIdRef.current = activeCommentId;
      const comm = commentsRef.current.find((c) => c.id === activeCommentId);
      if (comm) {
        const doc = viewRef.current.state.doc;
        const from = Math.max(0, Math.min(comm.from, doc.length));
        const to = Math.max(from, Math.min(comm.to, doc.length));
        isProgrammaticSelectionRef.current = true;
        viewRef.current.dispatch({
          selection: { anchor: from, head: to },
          effects: EditorView.scrollIntoView(from, { y: 'center' }),
        });
        window.setTimeout(() => {
          isProgrammaticSelectionRef.current = false;
        }, 100);
      }
    } else if (!activeCommentId) {
      lastScrolledCommentIdRef.current = null;
    }
  }, [activeCommentId]);

  // Receptor imperativo de updates OT (zero perda por batching React + Gap Recovery)
  const applyCollabUpdatesBatch = useCallback((batch: CollabUpdatesBatch) => {
    const view = viewRef.current;
    if (!view) return;

    if (collabEpochRef.current && batch.epoch && batch.epoch !== collabEpochRef.current) {
      onRequestReconcileRef.current?.(batch.file);
      return;
    }

    const isActive = batch.file === activeFileRef.current;
    const targetState = isActive ? view.state : fileStatesRef.current.get(batch.file);
    if (!targetState) return;

    const syncedVer = getSyncedVersion(targetState);

    // Gap detectado: solicita os updates faltantes desde syncedVer em vez de falhar
    if (batch.fromVersion > syncedVer) {
      onPullUpdatesRef.current?.(batch.file, syncedVer, batch.epoch);
      return;
    }

    const sliceOffset = Math.max(0, syncedVer - batch.fromVersion);
    const effectiveUpdates = batch.updates.slice(sliceOffset);

    if (effectiveUpdates.length === 0) {
      if (isActive) {
        view.dispatch({ effects: ackCollabPushEffect.of(undefined) });
      }
      return;
    }

    try {
      const parsedUpdates = effectiveUpdates.map((u) => ({
        changes: ChangeSet.fromJSON(u.changes),
        clientID: u.clientID,
      }));
      const tr = receiveUpdates(targetState, parsedUpdates);

      if (isActive) {
        const ackTr = tr.state.update({
          effects: [
            ackCollabPushEffect.of(undefined),
            syncedUpdatesAppliedEffect.of(parsedUpdates),
          ],
        });
        view.dispatch([tr, ackTr]);
        fileStatesRef.current.set(batch.file, view.state);
        updateLinePositionsRef.current();
      } else {
        const bgSyncedTr = tr.state.update({
          effects: syncedUpdatesAppliedEffect.of(parsedUpdates),
        });
        fileStatesRef.current.set(batch.file, bgSyncedTr.state);
        if (batch.file.endsWith('.bib')) {
          onBackgroundFileContentChangeRef.current?.(batch.file, bgSyncedTr.state.doc.toString());
        }
      }
    } catch (err) {
      console.warn('[Collab Receive] Falha ao aplicar lote; tentando PULL_UPDATES:', err);
      onPullUpdatesRef.current?.(batch.file, syncedVer, collabEpochRef.current || batch.epoch);
    }
  }, []);

  // Resync canônico limpo (SNAPSHOT_RESTORED / RESYNC_REQUIRED / mudança de collabEpoch)
  const resyncFileState = useCallback(
    (targetFile: string, newContent: string, newVersion: number, options?: ResyncFileOptions) => {
      const clearAll = options?.clearAll ?? false;
      const preserveUnconfirmed = options?.preserveUnconfirmed ?? true;
      const view = viewRef.current;

      if (view && activeFileRef.current) {
        fileStatesRef.current.set(activeFileRef.current, view.state);
      }

      if (clearAll) {
        if (preserveUnconfirmed) {
          for (const [fileKey, oldState] of fileStatesRef.current.entries()) {
            const pending = sendableUpdates(oldState);
            if (pending.length > 0) {
              unconfirmedStashRef.current.set(fileKey, {
                oldSyncedDoc: oldState.field(syncedDocField),
                pending,
              });
            }
          }
        } else {
          unconfirmedStashRef.current.clear();
        }
        fileStatesRef.current.clear();
      } else {
        const oldState = fileStatesRef.current.get(targetFile);
        if (preserveUnconfirmed && oldState) {
          const pending = sendableUpdates(oldState);
          if (pending.length > 0) {
            unconfirmedStashRef.current.set(targetFile, {
              oldSyncedDoc: oldState.field(syncedDocField),
              pending,
            });
          }
        } else if (!preserveUnconfirmed) {
          unconfirmedStashRef.current.delete(targetFile);
        }
        fileStatesRef.current.delete(targetFile);
      }

      if (!view) return;

      // Só substitui a view ativa quando targetFile corresponde à aba realmente ativa
      if (targetFile === activeFileRef.current) {
        const freshState = EditorState.create({
          doc: newContent,
          extensions: buildExtensionsForFile(newVersion),
        });
        fileStatesRef.current.set(targetFile, freshState);
        view.setState(freshState);
        syncDynamicCompartments(view);
        if (preserveUnconfirmed) {
          applyStashedUnconfirmed(view, targetFile, newContent);
        }
        onHistoryChangeRef.current?.(getHistoryStatus(view.state));
        updateLinePositionsRef.current();
      }
    },
    [applyStashedUnconfirmed, buildExtensionsForFile, syncDynamicCompartments]
  );

  useEffect(() => {
    onRegisterCollabUpdatesListener?.(applyCollabUpdatesBatch);
    return () => {
      onRegisterCollabUpdatesListener?.(null);
    };
  }, [applyCollabUpdatesBatch, onRegisterCollabUpdatesListener]);

  useEffect(() => {
    onRegisterResyncListener?.(resyncFileState);
    return () => {
      onRegisterResyncListener?.(null);
    };
  }, [resyncFileState, onRegisterResyncListener]);

  useEffect(() => {
    if (externalScrollTop !== undefined && viewRef.current) {
      const scroller = viewRef.current.scrollDOM;
      if (Math.abs(scroller.scrollTop - externalScrollTop) > 5) {
        scroller.scrollTop = externalScrollTop;
      }
    }
  }, [externalScrollTop]);

  return (
    <Box
      sx={{
        flex: 1,
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        backgroundColor: 'background.default',
        overflow: 'hidden',
      }}
    >
      <EditorStatusBar
        saveStatus={saveStatus}
        lastSavedAt={lastSavedAt}
        activeEditor={activeEditor}
        uiLanguage={settings.uiLanguage}
        grammarError={grammarError}
      />

      <Box
        sx={{
          flex: 1,
          position: 'relative',
          overflow: 'hidden',
          display: 'flex',
          flexDirection: 'column',
        }}
      >
        <Box
          ref={containerRef}
          sx={{
            flex: 1,
            overflow: 'hidden',
            display: 'flex',
            flexDirection: 'column',
            '--cm-cursor-color': currentUserColor || '#059669',
            '--cm-font-size': settings.fontSize || '13.5px',
            '--cm-line-height': settings.lineHeight || '1.65',
            '--cm-cursor-animation': settings.nonBlinkingCursor
              ? 'none !important'
              : 'cm-blink 1.2s ease-in-out infinite',
          }}
        />

        <EditorCommentDialog
          selectionPopup={selectionPopup}
          isInlineBoxOpen={isInlineBoxOpen}
          inlineCommentInput={inlineCommentInput}
          currentUserName={currentUserName}
          currentUserColor={currentUserColor}
          onOpenInlineBox={() => setIsInlineBoxOpen(true)}
          onClose={() => {
            setIsInlineBoxOpen(false);
            setSelectionPopup(null);
            setInlineCommentInput('');
          }}
          onCommentChange={setInlineCommentInput}
          onSaveComment={(from, to, text, contentText) => {
            if (onRequestAddComment) {
              onRequestAddComment(from, to, text, contentText);
            }
            setIsInlineBoxOpen(false);
            setSelectionPopup(null);
            setInlineCommentInput('');
          }}
        />
      </Box>
    </Box>
  );
}
