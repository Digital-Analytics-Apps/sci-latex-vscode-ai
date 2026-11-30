import {
  createContext,
  ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useSelector } from 'react-redux';
import { useProjectDetails } from '../../../hooks/useProjectQueries';
import type { RootState } from '../../../store';
import { DEFAULT_SETTINGS, EditorSettings } from '../../../types/settings';
import { CollabUpdatesBatch, ResyncFileOptions } from '../components/CodeMirrorEditor';
import { EditorTab } from '../components/EditorTabBar';
import { ProjectFile } from '../components/FileTreeSidebar';
import { HistoryStatus } from '../extensions/history/historyExtension';
import { useCollabWebSocket } from '../hooks/useCollabWebSocket';
import { useDocumentHistoryQuery } from '../hooks/useDocumentHistoryQuery';
import { useFlushDocumentMutation } from '../hooks/useFlushDocumentMutation';
import { useLatexCompiler } from '../hooks/useLatexCompiler';
import { EditorService } from '../services/editor.service';
import {
  Collaborator,
  CollabUpdateJSON,
  DeltaOperation,
  DocumentData,
  DocumentSnapshot,
  PersistenceAckPayload,
  RemoteCursor,
  ReviewComment,
  SaveStatus,
  SnapshotRestoredPayload,
} from '../types/collab.types';

export interface EditorActionsHandle {
  undo: () => boolean;
  redo: () => boolean;
  openSearch: () => boolean;
  insertSnippet: (snippet: string) => boolean;
  getSyncedVersions: () => Record<string, number>;
}

export interface CollabEditorContextValue {
  documentId: string;
  documentData: DocumentData | null;
  userId: string;
  userName: string;
  collaborators: Collaborator[];
  remoteCursors: Map<string, RemoteCursor>;
  activeFileRemoteCursors: RemoteCursor[];
  activeEditor: { userName: string; color: string; action: string } | null;
  saveStatus: SaveStatus;
  secondarySaveStatus: Record<string, SaveStatus>;
  lastSavedAt: string | null;
  isConnected: boolean;
  isOnline: boolean;
  isSynced: boolean;
  isFlushing: boolean;
  snapshots: DocumentSnapshot[];
  operations: DeltaOperation[];
  activeFile: string;
  setActiveFile: (file: string) => void;
  openTabs: EditorTab[];
  fileContents: Record<string, string>;
  settings: EditorSettings;
  updateSettings: (newSettings: Partial<EditorSettings>) => void;
  layoutMode: 'split' | 'editor' | 'pdf';
  setLayoutMode: (mode: 'split' | 'editor' | 'pdf') => void;
  showHistory: boolean;
  setShowHistory: (show: boolean | ((prev: boolean) => boolean)) => void;
  showReview: boolean;
  setShowReview: (show: boolean | ((prev: boolean) => boolean)) => void;
  showSettings: boolean;
  setShowSettings: (show: boolean | ((prev: boolean) => boolean)) => void;
  comments: ReviewComment[];
  activeCommentId: string | null;
  setActiveCommentId: (id: string | null) => void;
  isReviewer: boolean;
  historyStatus: HistoryStatus;
  setHistoryStatus: (status: HistoryStatus) => void;
  handleUndo: () => void;
  handleRedo: () => void;
  handleOpenSearch: () => void;
  registerEditorActions: (actions: EditorActionsHandle | null) => void;
  pdfBlobUrl: string | null;
  isCompiling: boolean;
  compileError: string | null;
  lastCompiledAt: string | null;
  recompile: () => Promise<void>;
  collabVersion: number;
  collabEpoch?: string;
  handlePushCollabUpdates: (
    file: string,
    version: number,
    updates: CollabUpdateJSON[],
    epoch?: string
  ) => boolean;
  handlePullUpdates: (file: string, version: number, epoch?: string) => boolean;
  handleDocContentChange: (content: string) => void;
  handleCursorMove: (position: number, selectionStart?: number, selectionEnd?: number) => void;
  handleManualFlush: (label?: string) => Promise<void>;
  handleRestoreSnapshot: (snapshotId: string) => void;
  handleOpenFile: (file: ProjectFile) => Promise<void>;
  handleCloseTab: (fileName: string) => void;
  handleInsertSnippet: (snippet: string) => void;
  handleAddComment: (
    content: string,
    explicitSelection?: { from: number; to: number; selectedText: string }
  ) => void;
  handleReplyComment: (commentId: string, content: string) => void;
  handleResolveComment: (commentId: string, status: 'open' | 'resolved') => void;
  handleDeleteComment: (commentId: string) => void;
  registerCollabUpdatesListener: (listener: ((batch: CollabUpdatesBatch) => void) | null) => void;
  registerResyncListener: (
    listener:
      ((file: string, content: string, version: number, options?: ResyncFileOptions) => void) | null
  ) => void;
  handleBackgroundFileContentChange: (file: string, content: string) => void;
  requestReconcile: (file?: string) => void;
}

const CollabEditorContext = createContext<CollabEditorContextValue | null>(null);

export function useCollabEditor(): CollabEditorContextValue {
  const context = useContext(CollabEditorContext);
  if (!context) {
    throw new Error('useCollabEditor deve ser utilizado dentro de CollabEditorProvider');
  }
  return context;
}

export interface CollabEditorProviderProps {
  documentId: string;
  children: ReactNode;
}

export function CollabEditorProvider({ documentId, children }: CollabEditorProviderProps) {
  const currentUser = useSelector((state: RootState) => state.auth.user);

  const userId = useMemo(() => {
    if (currentUser?.id) return currentUser.id;
    let id = localStorage.getItem('collab_userid');
    if (!id) {
      id = Math.random().toString(36).substring(2, 9);
      localStorage.setItem('collab_userid', id);
    }
    return id;
  }, [currentUser?.id]);

  const userName = useMemo(() => {
    return currentUser?.name || 'Autor';
  }, [currentUser?.name]);

  const [documentData, setDocumentData] = useState<DocumentData | null>(null);
  const documentDataRef = useRef<DocumentData | null>(null);
  const [operations, setOperations] = useState<DeltaOperation[]>([]);
  const [snapshots, setSnapshots] = useState<DocumentSnapshot[]>([]);
  const [saveStatus, setSaveStatus] = useState<SaveStatus>('synced');
  const [lastSavedAt, setLastSavedAt] = useState<string | null>(null);

  const [historyStatus, setHistoryStatus] = useState<HistoryStatus>({
    canUndo: false,
    canRedo: false,
    undoDepth: 0,
    redoDepth: 0,
    canUndoSelection: false,
    canRedoSelection: false,
  });
  const editorActionsRef = useRef<EditorActionsHandle | null>(null);

  const handleUndo = useCallback(() => {
    editorActionsRef.current?.undo();
  }, []);

  const handleRedo = useCallback(() => {
    editorActionsRef.current?.redo();
  }, []);

  const handleOpenSearch = useCallback(() => {
    editorActionsRef.current?.openSearch();
  }, []);

  const registerEditorActions = useCallback((actions: EditorActionsHandle | null) => {
    editorActionsRef.current = actions;
  }, []);

  const { data: projectDetails } = useProjectDetails(documentId);

  const isReviewer = useMemo(() => {
    if (!currentUser) return false;
    if (currentUser.role === 'REVIEWER') return true;
    if (projectDetails?.members) {
      return projectDetails.members.some(
        (m) =>
          m.role === 'REVIEWER' && (m.userId === currentUser.id || m.user?.id === currentUser.id)
      );
    }
    return false;
  }, [currentUser, projectDetails]);

  const { data: historyData } = useDocumentHistoryQuery(documentId);
  const flushMutation = useFlushDocumentMutation(documentId);
  const isFlushing = flushMutation.isPending;

  const [activeFile, setActiveFile] = useState<string>('');
  const activeFileRef = useRef<string>(activeFile);
  activeFileRef.current = activeFile;
  const [openTabs, setOpenTabs] = useState<EditorTab[]>([]);
  const [fileContents, setFileContents] = useState<Record<string, string>>({});
  const fileContentsRef = useRef<Record<string, string>>({});
  const [secondarySaveStatus] = useState<Record<string, SaveStatus>>({});
  const [collabVersion, setCollabVersion] = useState<number>(0);
  const [collabEpoch, setCollabEpoch] = useState<string | undefined>(undefined);
  const collabEpochRef = useRef<string | undefined>(undefined);
  const [fileCollabVersions, setFileCollabVersions] = useState<Record<string, number>>({});
  const [isSynced, setIsSynced] = useState<boolean>(false);

  const [layoutMode, setLayoutMode] = useState<'split' | 'editor' | 'pdf'>('split');
  const [showHistory, setShowHistory] = useState<boolean>(false);
  const [showReview, setShowReview] = useState<boolean>(false);
  const [showSettings, setShowSettings] = useState<boolean>(false);
  const [comments, setComments] = useState<ReviewComment[]>([]);
  const [activeCommentId, setActiveCommentId] = useState<string | null>(null);

  const [settings, setSettings] = useState<EditorSettings>(() => {
    try {
      const saved = localStorage.getItem('sci_latex_editor_settings');
      if (saved) return { ...DEFAULT_SETTINGS, ...JSON.parse(saved) };
    } catch (e) {
      console.error('Falha ao carregar configurações salvas:', e);
    }
    return DEFAULT_SETTINGS;
  });

  const updateSettings = useCallback((newSettings: Partial<EditorSettings>) => {
    setSettings((prev) => {
      const updated = { ...prev, ...newSettings };
      try {
        localStorage.setItem('sci_latex_editor_settings', JSON.stringify(updated));
      } catch (e) {
        console.error('Falha ao salvar configurações:', e);
      }
      return updated;
    });
  }, []);

  const { pdfBlobUrl, isCompiling, compileError, lastCompiledAt, recompile } =
    useLatexCompiler(documentId);

  useEffect(() => {
    documentDataRef.current = documentData;
    if (documentData?.mainEntryPath) {
      const rootPath = documentData.mainEntryPath;
      setActiveFile((prev) => (!prev || prev === 'main.tex' ? rootPath : prev));
      setOpenTabs((prev) => {
        const hasMain = prev.some((tab) => tab.isMain);
        if (!hasMain) {
          return [{ id: rootPath, name: rootPath, type: 'tex', isMain: true }, ...prev];
        }
        return prev.map((tab) => (tab.isMain ? { ...tab, name: rootPath, id: rootPath } : tab));
      });
    }
  }, [documentData]);

  useEffect(() => {
    if (historyData) {
      if (historyData.snapshots) setSnapshots(historyData.snapshots);
      if (historyData.operations) setOperations(historyData.operations.slice(-30).reverse());
    }
  }, [historyData]);

  const collabUpdatesListenerRef = useRef<((batch: CollabUpdatesBatch) => void) | null>(null);
  const registerCollabUpdatesListener = useCallback(
    (listener: ((batch: CollabUpdatesBatch) => void) | null) => {
      collabUpdatesListenerRef.current = listener;
    },
    []
  );

  const resyncListenerRef = useRef<
    ((file: string, content: string, version: number, options?: ResyncFileOptions) => void) | null
  >(null);
  const registerResyncListener = useCallback(
    (
      listener:
        | ((file: string, content: string, version: number, options?: ResyncFileOptions) => void)
        | null
    ) => {
      resyncListenerRef.current = listener;
    },
    []
  );

  const pullUpdatesRef = useRef<
    ((file: string, version: number, epoch?: string) => boolean) | null
  >(null);
  const requestReconcileRef = useRef<((file?: string) => void) | null>(null);

  const handleSyncInit = useCallback(
    (
      doc: DocumentData,
      _collabs: Collaborator[],
      initialComments: ReviewComment[] | undefined,
      initCollabVersion: number,
      initCollabEpoch: string,
      initFileVersions?: Record<string, number>
    ) => {
      const prevEpoch = collabEpochRef.current;
      const isReconnecting = Boolean(documentDataRef.current);

      documentDataRef.current = doc;
      collabEpochRef.current = initCollabEpoch;
      setCollabEpoch(initCollabEpoch);
      setDocumentData(doc);
      if (initialComments) setComments(initialComments);

      const rootPath = doc.mainEntryPath || 'main.tex';
      setCollabVersion(initCollabVersion);
      setFileCollabVersions({
        [rootPath]: initCollabVersion,
        ...(initFileVersions || {}),
      });
      setActiveFile((prev) => (prev && prev !== 'main.tex' ? prev : rootPath));
      setOpenTabs((prev) => {
        const hasMain = prev.some((tab) => tab.isMain);
        if (!hasMain) {
          return [{ id: rootPath, name: rootPath, type: 'tex', isMain: true }, ...prev];
        }
        return prev.map((tab) => (tab.isMain ? { ...tab, name: rootPath, id: rootPath } : tab));
      });
      setIsSynced(true);

      if (isReconnecting) {
        if (prevEpoch && prevEpoch === initCollabEpoch) {
          // Mesma sessão em memória no servidor: busca apenas updates perdidos durante a queda
          const localVersions = editorActionsRef.current?.getSyncedVersions() || {
            [rootPath]: initCollabVersion,
          };
          for (const [filePath, ver] of Object.entries(localVersions)) {
            pullUpdatesRef.current?.(filePath, ver, initCollabEpoch);
          }
        } else {
          // Servidor reiniciou ou evictou o doc (nova época): limpa estados antigos preservando unconfirmed
          const currentActive = activeFileRef.current || rootPath;
          resyncListenerRef.current?.(rootPath, doc.content, initCollabVersion, {
            clearAll: true,
            preserveUnconfirmed: true,
          });
          if (currentActive !== rootPath) {
            // Se a aba ativa é secundária, solicita conteúdo/versão canônicos desse arquivo
            requestReconcileRef.current?.(currentActive);
          }
        }
      }
    },
    []
  );

  const handleRemoteCollabUpdates = useCallback(
    (
      targetFile: string,
      fromVersion: number,
      version: number,
      epoch: string,
      updates: CollabUpdateJSON[],
      status?: 'pending_debounce' | 'synced'
    ) => {
      collabUpdatesListenerRef.current?.({
        file: targetFile,
        fromVersion,
        version,
        epoch,
        updates,
      });

      if (status === 'pending_debounce') {
        setSaveStatus('pending_debounce');
      }

      setFileCollabVersions((prev) => ({ ...prev, [targetFile]: version }));
      const rootPath = documentDataRef.current?.mainEntryPath || 'main.tex';
      if (targetFile === rootPath) {
        setCollabVersion(version);
      } else if (!targetFile.endsWith('.bib')) {
        // Se arquivo secundário foi alterado remotamente e não está em memória no editor,
        // limpa cache de texto para forçar leitura fresca ao abrir a aba
        delete fileContentsRef.current[targetFile];
        setFileContents((prev) => {
          if (!(targetFile in prev)) return prev;
          const next = { ...prev };
          delete next[targetFile];
          return next;
        });
      }
    },
    []
  );

  const handleResyncRequired = useCallback(
    (targetFile: string, content: string, version: number, epoch: string) => {
      collabEpochRef.current = epoch;
      setCollabEpoch(epoch);
      const rootPath = documentDataRef.current?.mainEntryPath || 'main.tex';
      if (targetFile === rootPath) {
        setDocumentData((prev) => (prev ? { ...prev, content } : prev));
        setCollabVersion(version);
      } else {
        fileContentsRef.current[targetFile] = content;
        setFileContents((prev) => ({ ...prev, [targetFile]: content }));
        setFileCollabVersions((prev) => ({ ...prev, [targetFile]: version }));
      }
      resyncListenerRef.current?.(targetFile, content, version, {
        clearAll: false,
        preserveUnconfirmed: true,
      });
    },
    []
  );

  const handleReconcileSync = useCallback(
    (file: string, content: string, version: number, epoch?: string) => {
      if (epoch) {
        collabEpochRef.current = epoch;
        setCollabEpoch(epoch);
      }
      const rootPath = documentDataRef.current?.mainEntryPath || 'main.tex';
      if (file === rootPath) {
        setDocumentData((prev) => (prev ? { ...prev, content } : prev));
        setCollabVersion(version);
      } else {
        fileContentsRef.current[file] = content;
        setFileContents((prev) => ({ ...prev, [file]: content }));
        setFileCollabVersions((prev) => ({ ...prev, [file]: version }));
      }
      setSaveStatus('synced');
      resyncListenerRef.current?.(file, content, version, {
        clearAll: false,
        preserveUnconfirmed: true,
      });
    },
    []
  );

  const handleFileContentUpdated = useCallback(
    (file: string, content: string, version: number, epoch: string) => {
      handleResyncRequired(file, content, version, epoch);
    },
    [handleResyncRequired]
  );

  const handleSnapshotSaved = useCallback((snapshot: DocumentSnapshot, time: string) => {
    setSnapshots((prev) => (prev.some((s) => s.id === snapshot.id) ? prev : [snapshot, ...prev]));
    setSaveStatus('synced');
    setLastSavedAt(time);
    setDocumentData((prev) =>
      prev ? { ...prev, content: snapshot.content, version: snapshot.version } : prev
    );
    // Não chama resync/reconcile aqui: digitação posterior ao disparo do checkpoint permanece intacta no OT
  }, []);

  const handlePersistenceAck = useCallback((payload: PersistenceAckPayload) => {
    setSaveStatus('synced');
    setLastSavedAt(new Date(payload.timestamp).toLocaleTimeString());
    setDocumentData((prev) =>
      prev ? { ...prev, version: Math.max(prev.version, payload.version) } : prev
    );
  }, []);

  const handleSnapshotRestored = useCallback((payload: SnapshotRestoredPayload) => {
    const rootPath = documentDataRef.current?.mainEntryPath || 'main.tex';
    const nextEpoch = payload.collabEpoch;
    if (nextEpoch) {
      collabEpochRef.current = nextEpoch;
      setCollabEpoch(nextEpoch);
    }
    const nextCollabVersion = payload.collabVersion ?? 0;

    setDocumentData((prev) =>
      prev
        ? {
            ...prev,
            content: payload.snapshot.content,
            version: payload.snapshot.version,
          }
        : prev
    );
    setCollabVersion(nextCollabVersion);
    setFileCollabVersions({ [rootPath]: nextCollabVersion });

    const nextFileContents: Record<string, string> = {};
    if (payload.files) {
      for (const f of payload.files) {
        const fPath = 'path' in f ? f.path : f.name;
        if (fPath && fPath !== rootPath && typeof f.content === 'string') {
          nextFileContents[fPath] = f.content;
        }
      }
    }
    fileContentsRef.current = nextFileContents;
    setFileContents(nextFileContents);
    setSaveStatus('synced');

    const currentActive = activeFileRef.current || rootPath;
    if (currentActive !== rootPath) {
      if (currentActive in nextFileContents) {
        resyncListenerRef.current?.(
          currentActive,
          nextFileContents[currentActive],
          nextCollabVersion,
          {
            clearAll: true,
            preserveUnconfirmed: false,
          }
        );
        return;
      }
      // Arquivo secundário ativo não existe mais no snapshot restaurado: volta para a raiz
      setActiveFile(rootPath);
    }
    resyncListenerRef.current?.(rootPath, payload.snapshot.content, nextCollabVersion, {
      clearAll: true,
      preserveUnconfirmed: false,
    });
  }, []);

  const handleCommentAdded = useCallback((comment: ReviewComment) => {
    setComments((prev) => [comment, ...prev.filter((c) => c.id !== comment.id)]);
    setShowReview(true);
    setActiveCommentId(comment.id);
  }, []);

  const handleCommentRepliedOrResolved = useCallback((comment: ReviewComment) => {
    setComments((prev) => prev.map((c) => (c.id === comment.id ? comment : c)));
  }, []);

  const handleCommentDeleted = useCallback((commentId: string) => {
    setComments((prev) => prev.filter((c) => c.id !== commentId));
    setActiveCommentId((prev) => (prev === commentId ? null : prev));
  }, []);

  const {
    isConnected,
    isOnline,
    collaborators,
    remoteCursors,
    activeEditor,
    sendCollabUpdates,
    pullUpdates,
    restoreSnapshot,
    sendCursorMove,
    sendRawMessage,
    requestReconcile,
  } = useCollabWebSocket({
    documentId,
    userId,
    userName,
    activeFile,
    onRemoteCollabUpdates: handleRemoteCollabUpdates,
    onResyncRequired: handleResyncRequired,
    onSyncInit: handleSyncInit,
    onSnapshotSaved: handleSnapshotSaved,
    onPersistenceAck: handlePersistenceAck,
    onSnapshotRestored: handleSnapshotRestored,
    onReconcileSync: handleReconcileSync,
    onFileContentUpdated: handleFileContentUpdated,
    onCommentAdded: handleCommentAdded,
    onCommentRepliedOrResolved: handleCommentRepliedOrResolved,
    onCommentDeleted: handleCommentDeleted,
  });

  pullUpdatesRef.current = pullUpdates;
  requestReconcileRef.current = requestReconcile;

  useEffect(() => {
    if (isConnected) {
      sendCursorMove(0, activeFile);
    }
  }, [activeFile, isConnected, sendCursorMove]);

  const initialCompileAttemptedRef = useRef<string | null>(null);
  const lastAutoCompiledContentRef = useRef<string | null>(null);

  const handleRecompileSafe = useCallback(async () => {
    if (!isOnline) {
      console.warn('[Compiler] Compilação cancelada: cliente em modo offline');
      return;
    }
    return recompile({
      engine: settings.engine,
      draftMode: settings.draftMode,
      stopOnError: settings.stopOnError,
    });
  }, [isOnline, recompile, settings.engine, settings.draftMode, settings.stopOnError]);

  useEffect(() => {
    if (documentData?.id && initialCompileAttemptedRef.current !== documentData.id && isOnline) {
      initialCompileAttemptedRef.current = documentData.id;
      lastAutoCompiledContentRef.current = JSON.stringify({
        content: documentData.content ?? '',
        fileContents,
        engine: settings.engine,
        draftMode: settings.draftMode,
        stopOnError: settings.stopOnError,
      });
      void handleRecompileSafe();
    }
  }, [
    documentData?.id,
    documentData?.content,
    fileContents,
    handleRecompileSafe,
    isOnline,
    settings.engine,
    settings.draftMode,
    settings.stopOnError,
  ]);

  useEffect(() => {
    if (!settings.autoCompile || !isSynced || !isOnline || !isConnected || !documentData?.id) {
      return;
    }

    const currentSignature = JSON.stringify({
      content: documentData.content ?? '',
      fileContents,
      engine: settings.engine,
      draftMode: settings.draftMode,
      stopOnError: settings.stopOnError,
    });

    if (lastAutoCompiledContentRef.current === currentSignature) {
      return;
    }

    const timer = window.setTimeout(() => {
      lastAutoCompiledContentRef.current = currentSignature;
      void handleRecompileSafe();
    }, 1500);

    return () => {
      window.clearTimeout(timer);
    };
  }, [
    settings.autoCompile,
    settings.engine,
    settings.draftMode,
    settings.stopOnError,
    isSynced,
    isOnline,
    isConnected,
    documentData?.id,
    documentData?.content,
    fileContents,
    handleRecompileSafe,
  ]);

  const handlePushCollabUpdates = useCallback(
    (file: string, version: number, updates: CollabUpdateJSON[], epoch?: string): boolean => {
      const sent = sendCollabUpdates(file, version, updates, epoch);
      if (sent) {
        setSaveStatus('pending_debounce');
      }
      return sent;
    },
    [sendCollabUpdates]
  );

  const handlePullUpdates = useCallback(
    (file: string, version: number, epoch?: string): boolean => {
      return pullUpdates(file, version, epoch);
    },
    [pullUpdates]
  );

  const handleDocContentChange = useCallback(
    (newContent: string) => {
      const rootPath = documentDataRef.current?.mainEntryPath || 'main.tex';
      if (activeFile === rootPath || !activeFile) {
        if (documentDataRef.current) {
          documentDataRef.current.content = newContent;
        }
        setDocumentData((prev) => (prev ? { ...prev, content: newContent } : prev));
      } else {
        fileContentsRef.current[activeFile] = newContent;
        setFileContents((prev) => ({ ...prev, [activeFile]: newContent }));
      }
    },
    [activeFile]
  );

  const handleCursorMove = useCallback(
    (position: number, selectionStart?: number, selectionEnd?: number) => {
      sendCursorMove(position, activeFile, selectionStart, selectionEnd);
    },
    [activeFile, sendCursorMove]
  );

  const handleManualFlush = useCallback(
    async (label?: string) => {
      try {
        const snap = await flushMutation.mutateAsync({ label });
        if (snap) {
          setSnapshots((prev) => (prev.some((s) => s.id === snap.id) ? prev : [snap, ...prev]));
          setSaveStatus('synced');
          setLastSavedAt(new Date().toLocaleTimeString());
        }
      } catch (err) {
        console.error('[Editor] Erro no flush manual:', err);
      }
    },
    [flushMutation]
  );

  const handleRestoreSnapshot = useCallback(
    (snapshotId: string) => {
      restoreSnapshot(snapshotId);
    },
    [restoreSnapshot]
  );

  const handleBackgroundFileContentChange = useCallback((file: string, content: string) => {
    fileContentsRef.current[file] = content;
    setFileContents((prev) => ({ ...prev, [file]: content }));
  }, []);

  const handleOpenFile = useCallback(
    async (file: ProjectFile) => {
      setOpenTabs((prev) => {
        if (prev.some((t) => t.name === file.name)) return prev;
        return [
          ...prev,
          {
            id: file.id,
            name: file.name,
            type: file.type,
            isMain: file.isMain,
          },
        ];
      });

      if (!file.isMain) {
        try {
          const snapshot = await EditorService.fetchFileContent({
            documentId,
            fileId: file.id,
          });
          fileContentsRef.current[file.name] = snapshot.content;
          setFileContents((prev) => ({ ...prev, [file.name]: snapshot.content }));
          setFileCollabVersions((prev) => ({ ...prev, [file.name]: snapshot.version }));
          if (snapshot.epoch && !collabEpochRef.current) {
            collabEpochRef.current = snapshot.epoch;
            setCollabEpoch(snapshot.epoch);
          }
        } catch (err) {
          console.error('[Editor] Erro ao buscar conteúdo do arquivo:', err);
          if (file.content !== undefined && file.content !== null) {
            fileContentsRef.current[file.name] = file.content;
            setFileContents((prev) => ({
              ...prev,
              [file.name]: file.content!,
            }));
          }
        }
      }
      setActiveFile(file.name);
    },
    [documentId]
  );

  const handleCloseTab = useCallback(
    (fileName: string) => {
      setOpenTabs((prev) => {
        const filtered = prev.filter((t) => t.name !== fileName);
        if (activeFile === fileName) {
          const rootName = documentDataRef.current?.mainEntryPath || 'main.tex';
          const next = filtered[filtered.length - 1] || { name: rootName };
          setActiveFile(next.name);
        }
        return filtered;
      });
    },
    [activeFile]
  );

  const handleInsertSnippet = useCallback((snippet: string) => {
    editorActionsRef.current?.insertSnippet(snippet);
  }, []);

  const handleAddComment = useCallback(
    (content: string, explicitSelection?: { from: number; to: number; selectedText: string }) => {
      sendRawMessage({
        type: 'ADD_COMMENT',
        comment: {
          documentId,
          file: activeFile,
          from: explicitSelection ? explicitSelection.from : 0,
          to: explicitSelection ? explicitSelection.to : 0,
          selectedText: explicitSelection ? explicitSelection.selectedText : '',
          content,
        },
      });
    },
    [documentId, activeFile, sendRawMessage]
  );

  const handleReplyComment = useCallback(
    (commentId: string, content: string) => {
      sendRawMessage({
        type: 'REPLY_COMMENT',
        commentId,
        content,
      });
    },
    [sendRawMessage]
  );

  const handleResolveComment = useCallback(
    (commentId: string, status: 'open' | 'resolved') => {
      sendRawMessage({
        type: 'RESOLVE_COMMENT',
        commentId,
        status,
      });
    },
    [sendRawMessage]
  );

  const handleDeleteComment = useCallback(
    (commentId: string) => {
      sendRawMessage({
        type: 'DELETE_COMMENT',
        commentId,
      });
    },
    [sendRawMessage]
  );

  const activeFileRemoteCursors = useMemo(() => {
    const currentPath = activeFile || documentData?.mainEntryPath || 'main.tex';
    const mainPath = documentData?.mainEntryPath || 'main.tex';
    return Array.from(remoteCursors.values()).filter((c) => (c.file || mainPath) === currentPath);
  }, [remoteCursors, activeFile, documentData?.mainEntryPath]);

  const effectiveSaveStatus: SaveStatus = !isConnected || !isOnline ? 'offline' : saveStatus;
  const activeCollabVersion =
    fileCollabVersions[activeFile] ??
    (activeFile === (documentData?.mainEntryPath || 'main.tex') ? collabVersion : 0);

  const value = useMemo<CollabEditorContextValue>(
    () => ({
      documentId,
      documentData,
      userId,
      userName,
      collaborators,
      remoteCursors,
      activeFileRemoteCursors,
      activeEditor,
      saveStatus: effectiveSaveStatus,
      secondarySaveStatus,
      lastSavedAt,
      isConnected: isConnected && isOnline,
      isOnline,
      isSynced,
      isFlushing,
      snapshots,
      operations,
      activeFile,
      setActiveFile,
      openTabs,
      fileContents,
      settings,
      updateSettings,
      layoutMode,
      setLayoutMode,
      showHistory,
      setShowHistory,
      showReview,
      setShowReview,
      showSettings,
      setShowSettings,
      comments,
      activeCommentId,
      setActiveCommentId,
      isReviewer,
      historyStatus,
      setHistoryStatus,
      handleUndo,
      handleRedo,
      handleOpenSearch,
      registerEditorActions,
      pdfBlobUrl,
      isCompiling,
      compileError,
      lastCompiledAt,
      recompile: handleRecompileSafe,
      collabVersion: activeCollabVersion,
      collabEpoch,
      handlePushCollabUpdates,
      handlePullUpdates,
      handleDocContentChange,
      handleCursorMove,
      handleManualFlush,
      handleRestoreSnapshot,
      handleOpenFile,
      handleCloseTab,
      handleInsertSnippet,
      handleAddComment,
      handleReplyComment,
      handleResolveComment,
      handleDeleteComment,
      registerCollabUpdatesListener,
      registerResyncListener,
      handleBackgroundFileContentChange,
      requestReconcile,
    }),
    [
      documentId,
      documentData,
      userId,
      userName,
      collaborators,
      remoteCursors,
      activeFileRemoteCursors,
      activeEditor,
      effectiveSaveStatus,
      secondarySaveStatus,
      lastSavedAt,
      isConnected,
      isOnline,
      isSynced,
      isFlushing,
      snapshots,
      operations,
      activeFile,
      openTabs,
      fileContents,
      settings,
      updateSettings,
      layoutMode,
      showHistory,
      showReview,
      showSettings,
      comments,
      activeCommentId,
      isReviewer,
      historyStatus,
      handleUndo,
      handleRedo,
      handleOpenSearch,
      registerEditorActions,
      pdfBlobUrl,
      isCompiling,
      compileError,
      lastCompiledAt,
      handleRecompileSafe,
      activeCollabVersion,
      collabEpoch,
      handlePushCollabUpdates,
      handlePullUpdates,
      handleDocContentChange,
      handleCursorMove,
      handleManualFlush,
      handleRestoreSnapshot,
      handleOpenFile,
      handleCloseTab,
      handleInsertSnippet,
      handleAddComment,
      handleReplyComment,
      handleResolveComment,
      handleDeleteComment,
      registerCollabUpdatesListener,
      registerResyncListener,
      handleBackgroundFileContentChange,
      requestReconcile,
    ]
  );

  return <CollabEditorContext.Provider value={value}>{children}</CollabEditorContext.Provider>;
}
