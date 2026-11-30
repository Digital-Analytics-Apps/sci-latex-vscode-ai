import { useCallback, useEffect, useRef, useState } from 'react';
import { WS_BASE } from '../../../constants/api.constants';
import { useNetworkStatus } from '../../../context/NetworkStatusContext';
import { EditorService } from '../services/editor.service';
import {
  ClientWsMessage,
  Collaborator,
  CollabUpdateJSON,
  DocumentData,
  DocumentSnapshot,
  PersistenceAckPayload,
  RemoteCursor,
  ReviewComment,
  ServerWsMessage,
  SnapshotRestoredPayload,
} from '../types/collab.types';

export interface UseCollabWebSocketProps {
  documentId: string;
  userId: string;
  userName: string;
  activeFile: string;
  onRemoteCollabUpdates?: (
    file: string,
    fromVersion: number,
    version: number,
    epoch: string,
    updates: CollabUpdateJSON[],
    status?: 'pending_debounce' | 'synced'
  ) => void;
  onResyncRequired?: (file: string, content: string, version: number, epoch: string) => void;
  onSyncInit: (
    document: DocumentData,
    collaborators: Collaborator[],
    comments: ReviewComment[] | undefined,
    collabVersion: number,
    collabEpoch: string,
    fileVersions?: Record<string, number>
  ) => void;
  onSnapshotSaved: (snapshot: DocumentSnapshot, time: string) => void;
  onPersistenceAck?: (payload: PersistenceAckPayload) => void;
  onSnapshotRestored?: (payload: SnapshotRestoredPayload) => void;
  onReconcileSync?: (file: string, content: string, version: number, epoch?: string) => void;
  onFileContentUpdated?: (file: string, content: string, version: number, epoch: string) => void;
  onCommentAdded?: (comment: ReviewComment) => void;
  onCommentRepliedOrResolved?: (comment: ReviewComment) => void;
  onCommentDeleted?: (commentId: string) => void;
}

const MAX_RECONNECT_DELAY_MS = 30000;

export function useCollabWebSocket({
  documentId,
  userId,
  userName,
  activeFile,
  onRemoteCollabUpdates,
  onResyncRequired,
  onSyncInit,
  onSnapshotSaved,
  onPersistenceAck,
  onSnapshotRestored,
  onReconcileSync,
  onFileContentUpdated,
  onCommentAdded,
  onCommentRepliedOrResolved,
  onCommentDeleted,
}: UseCollabWebSocketProps) {
  const { isOnline } = useNetworkStatus();
  const isOnlineRef = useRef(isOnline);
  const wasOnlineRef = useRef(isOnline);
  useEffect(() => {
    isOnlineRef.current = isOnline;
  }, [isOnline]);

  const [isConnected, setIsConnected] = useState(false);
  const isConnectedRef = useRef(false);
  const [collaborators, setCollaborators] = useState<Collaborator[]>([]);
  const [remoteCursors, setRemoteCursors] = useState<Map<string, RemoteCursor>>(new Map());
  const [activeEditor, setActiveEditor] = useState<{
    userName: string;
    color: string;
    action: string;
  } | null>(null);

  const activeEditorTimeoutRef = useRef<ReturnType<typeof window.setTimeout> | null>(null);
  const socketRef = useRef<WebSocket | null>(null);
  const messageQueueRef = useRef<string[]>([]);
  const connectRef = useRef<(() => void) | null>(null);
  const retryCountRef = useRef(0);
  const leaseDeniedCountRef = useRef(0);
  const isSyncedSessionRef = useRef(false);

  const activeFileRef = useRef(activeFile);
  useEffect(() => {
    activeFileRef.current = activeFile;
  }, [activeFile]);

  const callbacksRef = useRef({
    onRemoteCollabUpdates,
    onResyncRequired,
    onSyncInit,
    onSnapshotSaved,
    onPersistenceAck,
    onSnapshotRestored,
    onReconcileSync,
    onFileContentUpdated,
    onCommentAdded,
    onCommentRepliedOrResolved,
    onCommentDeleted,
  });
  useEffect(() => {
    callbacksRef.current = {
      onRemoteCollabUpdates,
      onResyncRequired,
      onSyncInit,
      onSnapshotSaved,
      onPersistenceAck,
      onSnapshotRestored,
      onReconcileSync,
      onFileContentUpdated,
      onCommentAdded,
      onCommentRepliedOrResolved,
      onCommentDeleted,
    };
  });

  useEffect(() => {
    let isDisposed = false;
    let connectingInFlight = false;
    let ticketAbortController: AbortController | null = null;
    let reconnectTimer: ReturnType<typeof window.setTimeout> | undefined;

    const scheduleReconnect = () => {
      if (isDisposed || !isOnlineRef.current) return;
      if (reconnectTimer !== undefined) {
        window.clearTimeout(reconnectTimer);
      }
      const baseDelay = Math.min(MAX_RECONNECT_DELAY_MS, 1000 * 2 ** retryCountRef.current);
      const jitter = Math.floor(Math.random() * 500);
      retryCountRef.current = Math.min(retryCountRef.current + 1, 6);

      reconnectTimer = window.setTimeout(() => {
        if (!isDisposed && isOnlineRef.current) {
          void connect();
        }
      }, baseDelay + jitter);
    };

    const connect = async () => {
      if (isDisposed || !isOnlineRef.current || connectingInFlight) return;
      if (
        socketRef.current &&
        (socketRef.current.readyState === WebSocket.OPEN ||
          socketRef.current.readyState === WebSocket.CONNECTING)
      ) {
        return;
      }

      connectingInFlight = true;
      const abortController = new AbortController();
      ticketAbortController = abortController;

      let ticketQuery: string;
      try {
        const { ticket } = await EditorService.issueWsTicket({
          documentId,
          signal: abortController.signal,
        });
        if (isDisposed || abortController.signal.aborted || !isOnlineRef.current) {
          return;
        }
        ticketQuery = `ticket=${encodeURIComponent(ticket)}&`;
      } catch (err) {
        if (isDisposed || abortController.signal.aborted) {
          return;
        }
        console.warn('[Collab WS] Falha ao obter ticket efêmero:', err);
        scheduleReconnect();
        return;
      } finally {
        connectingInFlight = false;
        if (ticketAbortController === abortController) {
          ticketAbortController = null;
        }
      }

      const wsUrl = `${WS_BASE}/ws/documents/${documentId}?${ticketQuery}userName=${encodeURIComponent(userName)}`;
      const ws = new WebSocket(wsUrl);
      socketRef.current = ws;

      ws.onopen = () => {
        if (isDisposed) {
          ws.close();
          return;
        }
        isConnectedRef.current = true;
        setIsConnected(true);
      };

      ws.onmessage = (event: MessageEvent<string>) => {
        try {
          const msg = JSON.parse(event.data) as ServerWsMessage;
          switch (msg.type) {
            case 'SYNC_INIT': {
              retryCountRef.current = 0;
              leaseDeniedCountRef.current = 0;
              isSyncedSessionRef.current = true;
              setCollaborators(msg.collaborators);
              callbacksRef.current.onSyncInit(
                msg.document,
                msg.collaborators,
                msg.comments,
                msg.version,
                msg.collabEpoch,
                msg.fileVersions
              );

              // Drena apenas mensagens não-OT enfileiradas (ex: comentários) após SYNC_INIT
              while (messageQueueRef.current.length > 0) {
                const queued = messageQueueRef.current.shift();
                if (queued && ws.readyState === WebSocket.OPEN) {
                  ws.send(queued);
                }
              }
              break;
            }

            case 'PULL_UPDATES_RESPONSE': {
              const targetFile = msg.file || activeFileRef.current;
              callbacksRef.current.onRemoteCollabUpdates?.(
                targetFile,
                msg.fromVersion ?? 0,
                msg.version,
                msg.epoch,
                msg.updates || [],
                msg.status
              );
              if (
                msg.author &&
                msg.author.userId !== userId &&
                targetFile === activeFileRef.current
              ) {
                setActiveEditor({
                  userName: msg.author.userName,
                  color: msg.author.color,
                  action: `digitou em ${targetFile}`,
                });
                if (activeEditorTimeoutRef.current !== null) {
                  window.clearTimeout(activeEditorTimeoutRef.current);
                }
                activeEditorTimeoutRef.current = window.setTimeout(() => {
                  setActiveEditor(null);
                  activeEditorTimeoutRef.current = null;
                }, 2500);
              }
              break;
            }

            case 'RESYNC_REQUIRED': {
              const targetFile = msg.file || activeFileRef.current;
              callbacksRef.current.onResyncRequired?.(
                targetFile,
                msg.content,
                msg.version,
                msg.epoch
              );
              break;
            }

            case 'COLLABORATOR_JOINED':
            case 'COLLABORATOR_LEFT':
              setCollaborators(msg.collaborators);
              if (msg.type === 'COLLABORATOR_LEFT') {
                setRemoteCursors((prev) => {
                  const map = new Map(prev);
                  map.delete(msg.userId);
                  return map;
                });
              }
              break;

            case 'CURSOR_UPDATE': {
              if (msg.user.userId !== userId) {
                setRemoteCursors((prev) => {
                  const map = new Map(prev);
                  map.set(msg.user.userId, {
                    userId: msg.user.userId,
                    userName: msg.user.userName,
                    color: msg.user.color,
                    position: msg.user.position,
                    selectionStart: msg.user.selectionStart,
                    selectionEnd: msg.user.selectionEnd,
                    file: msg.user.file || '',
                    lastActive: Date.now(),
                  });
                  return map;
                });
              }
              break;
            }

            case 'SNAPSHOT_SAVED':
              callbacksRef.current.onSnapshotSaved(msg.snapshot, msg.time);
              break;

            case 'RECONCILE_SYNC': {
              const targetFile = msg.file || activeFileRef.current;
              callbacksRef.current.onReconcileSync?.(
                targetFile,
                msg.content,
                msg.version,
                msg.epoch
              );
              break;
            }

            case 'FILE_CONTENT_UPDATED':
              callbacksRef.current.onFileContentUpdated?.(
                msg.file,
                msg.content,
                msg.version,
                msg.epoch
              );
              break;

            case 'PERSISTENCE_ACK':
              callbacksRef.current.onPersistenceAck?.(msg);
              break;

            case 'SNAPSHOT_RESTORED':
              callbacksRef.current.onSnapshotRestored?.(msg);
              break;

            case 'COMMENT_ADDED':
              callbacksRef.current.onCommentAdded?.(msg.comment);
              break;

            case 'COMMENT_REPLIED':
            case 'COMMENT_RESOLVED':
              callbacksRef.current.onCommentRepliedOrResolved?.(msg.comment);
              break;

            case 'COMMENT_DELETED':
              callbacksRef.current.onCommentDeleted?.(msg.commentId);
              break;

            case 'ERROR':
              console.warn(`[Collab WS Error] ${msg.code || 'ERROR'}: ${msg.message}`);
              break;
          }
        } catch (err) {
          console.error('[Collab WS] Erro ao processar mensagem:', err);
        }
      };

      ws.onclose = (event) => {
        isConnectedRef.current = false;
        isSyncedSessionRef.current = false;
        setIsConnected(false);
        // Não reconecta em loop quando o servidor rejeitou explicitamente por auth/permissão
        if (event.code === 4001 || event.code === 4003 || event.code === 4004) {
          return;
        }
        if (event.code === 4009) {
          leaseDeniedCountRef.current += 1;
          if (leaseDeniedCountRef.current > 10) {
            console.error(
              '[Collab WS] Limite de tentativas após erro 4009 atingido; interrompendo reconexão.'
            );
            return;
          }
        } else {
          leaseDeniedCountRef.current = 0;
        }
        scheduleReconnect();
      };

      ws.onerror = (err) => {
        console.warn('[Collab WS Error]:', err);
      };
    };

    connectRef.current = () => {
      void connect();
    };
    if (isOnlineRef.current) {
      void connect();
    }

    return () => {
      isDisposed = true;
      ticketAbortController?.abort();
      ticketAbortController = null;
      connectRef.current = null;
      isConnectedRef.current = false;
      isSyncedSessionRef.current = false;
      if (reconnectTimer !== undefined) {
        window.clearTimeout(reconnectTimer);
      }
      if (activeEditorTimeoutRef.current !== null) {
        window.clearTimeout(activeEditorTimeoutRef.current);
        activeEditorTimeoutRef.current = null;
      }
      if (socketRef.current) {
        socketRef.current.close();
        socketRef.current = null;
      }
    };
  }, [documentId, userId, userName]);

  useEffect(() => {
    const wasOnline = wasOnlineRef.current;
    wasOnlineRef.current = isOnline;

    if (!isOnline) {
      isConnectedRef.current = false;
      isSyncedSessionRef.current = false;
      setIsConnected(false);
      if (socketRef.current) {
        try {
          socketRef.current.close();
        } catch {
          // Socket já fechado
        }
        socketRef.current = null;
      }
    } else if (
      !wasOnline &&
      (!socketRef.current || socketRef.current.readyState === WebSocket.CLOSED)
    ) {
      connectRef.current?.();
    }
  }, [isOnline]);

  const sendImmediate = useCallback((payload: ClientWsMessage): boolean => {
    if (
      isOnlineRef.current &&
      socketRef.current &&
      socketRef.current.readyState === WebSocket.OPEN
    ) {
      socketRef.current.send(JSON.stringify(payload));
      return true;
    }
    return false;
  }, []);

  const sendQueued = useCallback(
    (payload: ClientWsMessage): void => {
      if (isSyncedSessionRef.current && sendImmediate(payload)) {
        return;
      }
      messageQueueRef.current.push(JSON.stringify(payload));
    },
    [sendImmediate]
  );

  const sendCollabUpdates = useCallback(
    (file: string, version: number, updates: CollabUpdateJSON[], epoch?: string): boolean => {
      return sendImmediate({
        type: 'PUSH_UPDATES',
        file,
        version,
        epoch,
        updates,
      });
    },
    [sendImmediate]
  );

  const pullUpdates = useCallback(
    (file: string, version: number, epoch?: string): boolean => {
      return sendImmediate({
        type: 'PULL_UPDATES',
        file,
        version,
        epoch,
      });
    },
    [sendImmediate]
  );

  const restoreSnapshot = useCallback(
    (snapshotId: string) => {
      sendQueued({
        type: 'RESTORE_SNAPSHOT',
        snapshotId,
      });
    },
    [sendQueued]
  );

  const sendCursorMove = useCallback(
    (position: number, file: string, selectionStart?: number, selectionEnd?: number) => {
      const targetFile = file || activeFileRef.current || 'main.tex';
      sendImmediate({
        type: 'CURSOR_MOVE',
        position,
        selectionStart,
        selectionEnd,
        file: targetFile,
      });
    },
    [sendImmediate]
  );

  const sendRawMessage = useCallback(
    (payload: ClientWsMessage) => {
      sendQueued(payload);
    },
    [sendQueued]
  );

  const requestReconcile = useCallback(
    (file?: string) => {
      sendImmediate({
        type: 'REQUEST_RECONCILE',
        file: file || activeFileRef.current,
      });
    },
    [sendImmediate]
  );

  return {
    isConnected: isConnected && isOnline,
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
  };
}
