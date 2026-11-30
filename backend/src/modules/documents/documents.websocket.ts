import { randomUUID } from 'node:crypto';
import type { SocketStream } from '@fastify/websocket';
import { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import WsClient, { type RawData, type WebSocket } from 'ws';
import { z } from 'zod';
import {
  POD_ID,
  POD_INTERNAL_URL,
  redisService,
  RedisService,
} from '../../infra/redis/redis.service';
import { WsClientMessageSchema } from './documents.schema';
import {
  CollabEpochMismatchError,
  CollabOwnershipLostError,
  CollabVersionOutOfSyncError,
  defaultDocumentsService,
  DocumentsService,
} from './documents.service';

const WsParamsSchema = z.object({
  documentId: z.string().min(1),
});

const WsQuerySchema = z.object({
  ticket: z.string().optional(),
  userName: z.string().optional(),
});

interface ClientMeta {
  ws: WebSocket;
  userId: string;
  userName: string;
  documentId: string;
  color: string;
  role: string;
  isReadOnly: boolean;
}

interface WsJwtPayload {
  sub: string;
  name?: string;
  role?: string;
  purpose?: string;
  documentId?: string;
}

export interface DocumentsWebSocketPluginOptions {
  service?: DocumentsService;
  redis?: RedisService;
}

// Mapa de salas de documentos: documentId => Set de sockets conectados
const documentRooms = new Map<string, Set<ClientMeta>>();
const leaseHeartbeats = new Map<string, NodeJS.Timeout>();

const USER_COLORS = [
  '#2563eb',
  '#059669',
  '#ea580c',
  '#9333ea',
  '#e11d48',
  '#0891b2',
  '#4f46e5',
  '#d97706',
];

function resolveSocket(connection: SocketStream | WebSocket): WebSocket {
  if ('socket' in connection && connection.socket) {
    return connection.socket;
  }
  return connection as WebSocket;
}

function getDocumentClients(documentId: string): ClientMeta[] {
  const room = documentRooms.get(documentId);
  return room ? Array.from(room) : [];
}

function sendJson(socket: WebSocket, payload: unknown): void {
  if (socket.readyState === 1) {
    socket.send(JSON.stringify(payload));
  }
}

function broadcastToRoom(documentId: string, payload: unknown, excludeWs?: WebSocket): void {
  const room = documentRooms.get(documentId);
  if (!room) return;

  const data = JSON.stringify(payload);
  for (const client of room) {
    if (client.ws !== excludeWs && client.ws.readyState === 1) {
      client.ws.send(data);
    }
  }
}

export function getLiveWebSocketStats() {
  let connectedSockets = 0;
  for (const clientSet of documentRooms.values()) {
    connectedSockets += clientSet.size;
  }
  return {
    activeRoomsCount: documentRooms.size,
    connectedSocketsCount: connectedSockets,
    podId: POD_ID,
  };
}

function relayWebSocketToOwnerPod(
  clientSocket: WebSocket,
  documentId: string,
  ownerInternalUrl: string,
  rawToken: string | undefined,
  userName?: string
): void {
  const wsBase = ownerInternalUrl.replace(/^http/i, 'ws');
  const query = userName ? `?userName=${encodeURIComponent(userName)}` : '';
  const targetUrl = `${wsBase}/ws/documents/${encodeURIComponent(documentId)}${query}`;
  const pendingFrames: Array<{ data: RawData; isBinary: boolean }> = [];

  const upstream = new WsClient(targetUrl, {
    headers: {
      ...(rawToken ? { authorization: `Bearer ${rawToken}` } : {}),
      'x-scia-relayed-from': POD_ID,
    },
  });

  upstream.on('open', () => {
    while (pendingFrames.length > 0 && upstream.readyState === 1) {
      const frame = pendingFrames.shift()!;
      upstream.send(frame.data, { binary: frame.isBinary });
    }
  });

  upstream.on('message', (data, isBinary) => {
    if (clientSocket.readyState === 1) {
      clientSocket.send(data, { binary: isBinary });
    }
  });

  clientSocket.on('message', (data, isBinary) => {
    if (upstream.readyState === 1) {
      upstream.send(data, { binary: isBinary });
    } else if (upstream.readyState === 0) {
      pendingFrames.push({ data, isBinary });
    }
  });

  upstream.on('close', (code, reason) => {
    if (clientSocket.readyState === 1) {
      const safeCode = code >= 1000 && code <= 4999 ? code : 1011;
      clientSocket.close(safeCode, reason.toString());
    }
  });

  clientSocket.on('close', (code, reason) => {
    if (upstream.readyState === 1 || upstream.readyState === 0) {
      const safeCode = code >= 1000 && code <= 4999 ? code : 1000;
      upstream.close(safeCode, reason.toString());
    }
  });

  upstream.on('error', (err) => {
    console.warn(
      `[Collab WS Relay] Falha ao conectar no Pod Dono (${ownerInternalUrl}):`,
      err.message
    );
    if (clientSocket.readyState === 1) {
      sendJson(clientSocket, {
        type: 'ERROR',
        code: 'POD_LEASE_HELD',
        message: 'Pod proprietário indisponível temporariamente. Reconecte.',
      });
      clientSocket.close(4009, 'Owner Pod Unreachable');
    }
  });
}

export const documentsWebSocketPlugin: FastifyPluginAsyncZod<
  DocumentsWebSocketPluginOptions
> = async (fastify, options) => {
  const service = options.service ?? defaultDocumentsService;
  const redis = options.redis ?? redisService;

  const unsubscribeFileUpdates = service.onFileContentUpdated((event) => {
    broadcastToRoom(event.documentId, {
      type: 'FILE_CONTENT_UPDATED',
      file: event.file,
      content: event.content,
      version: event.version,
      epoch: event.epoch,
    });
  });

  const unsubscribeSnapshotSaved = service.onSnapshotSaved(({ documentId: docId, snapshot }) => {
    broadcastToRoom(docId, {
      type: 'SNAPSHOT_SAVED',
      snapshot,
      version: snapshot.version,
      time: new Date().toLocaleTimeString(),
    });
  });

  const unsubscribePersistence = service.onPersistenceConfirmed((event) => {
    broadcastToRoom(event.documentId, {
      type: 'PERSISTENCE_ACK',
      ...(event.snapshotId ? { snapshotId: event.snapshotId } : {}),
      version: event.version,
      timestamp: event.timestamp,
    });
  });

  const evictInterval = setInterval(
    () => {
      service
        .evictInactiveDocs(10 * 60 * 1000, (docId) => (documentRooms.get(docId)?.size ?? 0) > 0)
        .catch((err: unknown) => {
          console.warn('[Collab Eviction Warning]:', err);
        });
    },
    5 * 60 * 1000
  );

  fastify.addHook('onClose', async () => {
    unsubscribeFileUpdates();
    unsubscribeSnapshotSaved();
    unsubscribePersistence();
    clearInterval(evictInterval);
    for (const hb of leaseHeartbeats.values()) {
      clearInterval(hb);
    }
    leaseHeartbeats.clear();
  });

  fastify.get(
    '/ws/documents/:documentId',
    {
      websocket: true,
      schema: {
        tags: ['Documents Collab'],
        summary: 'WebSocket real-time connection for collaborative editing',
        params: WsParamsSchema,
        querystring: WsQuerySchema,
      },
    },
    async (connection: SocketStream, req) => {
      const socket = resolveSocket(connection);
      const { documentId } = req.params;
      const { ticket: queryTicket, userName: queryUserName } = req.query;

      // Autenticação obrigatória via Ticket Efêmero, Header Authorization ou Cookie HttpOnly
      let authenticatedUser: WsJwtPayload | null = null;
      let rawToken: string | undefined;
      try {
        const bearerToken = req.headers.authorization
          ? req.headers.authorization.replace(/^Bearer\s+/i, '')
          : null;
        rawToken = queryTicket || bearerToken || req.cookies?.accessToken || undefined;

        if (rawToken) {
          const decoded = fastify.jwt.verify<WsJwtPayload>(rawToken);
          if (decoded && decoded.sub) {
            if (decoded.purpose === 'ws-ticket' && decoded.documentId !== documentId) {
              throw new Error('Ticket emitido para outro documento.');
            }
            authenticatedUser = decoded;
          }
        }
      } catch (authErr: unknown) {
        const message = authErr instanceof Error ? authErr.message : String(authErr);
        console.warn(`[Collab WS Auth] Token/Ticket inválido para doc ${documentId}:`, message);
      }

      if (!authenticatedUser) {
        sendJson(socket, {
          type: 'ERROR',
          code: 'UNAUTHORIZED',
          message: 'Autenticação JWT válida é obrigatória para conexão colaborativa.',
        });
        socket.close(4001, 'Unauthorized');
        return;
      }

      const userId = authenticatedUser.sub;
      const userRole = authenticatedUser.role || 'AUTHOR';
      const userName =
        authenticatedUser.name || queryUserName || `Usuário-${userId.substring(0, 4)}`;

      // Autorização no projeto/documento
      const access = await service.checkDocumentAccess(userId, userRole, documentId);
      if (!access.exists) {
        sendJson(socket, {
          type: 'ERROR',
          code: 'NOT_FOUND',
          message: `Documento ${documentId} não encontrado.`,
        });
        socket.close(4004, 'Document Not Found');
        return;
      }
      if (!access.allowed) {
        sendJson(socket, {
          type: 'ERROR',
          code: 'FORBIDDEN',
          message: 'Sem permissão para acessar este documento.',
        });
        socket.close(4003, 'Forbidden');
        return;
      }

      // Serializa abertura da sala + aquisição de lease Redis + geração PG + hidratação inicial
      // sob withDocumentLock(documentId) para evitar duplo incremento de ownerGeneration ou colisão de cor/epoch
      // quando múltiplos coautores/abas conectam simultaneamente à sala vazia.
      const joinOutcome = await service.withDocumentLock(documentId, async () => {
        if (socket.readyState !== 1) {
          return { status: 'closed' as const };
        }

        const currentRoom = documentRooms.get(documentId);
        const isFirstClientInRoom = !currentRoom || currentRoom.size === 0;

        if (isFirstClientInRoom) {
          try {
            const lease = await redis.acquireDocumentLease(
              documentId,
              POD_ID,
              15,
              POD_INTERNAL_URL
            );
            if (!lease.acquired) {
              return { status: 'lease_denied' as const, lease };
            }
            const pgGeneration = await service.acquireDocumentOwnership(documentId);
            const doc = await service.getDocument(documentId);
            service.setDocumentOwnerGeneration(documentId, pgGeneration);
            console.log(
              `[Collab WS Fencing] 👑 Pod ${POD_ID} assumiu titularidade do documento ${documentId} (Geração PG: ${pgGeneration}, Redis: ${lease.generation})`
            );

            const color = USER_COLORS[0];
            const joinedClient: ClientMeta = {
              ws: socket,
              userId,
              userName,
              documentId,
              color,
              role: access.effectiveRole,
              isReadOnly: access.isReadOnly,
            };
            const roomSet = currentRoom ?? new Set<ClientMeta>();
            roomSet.add(joinedClient);
            documentRooms.set(documentId, roomSet);

            return {
              status: 'joined' as const,
              client: joinedClient,
              doc,
              comments: service.getComments(documentId),
              version: service.getCollabVersion(documentId, doc.mainEntryPath),
              collabEpoch: doc.collabEpoch || service.getCollabEpoch(documentId) || '',
              fileVersions: service.getAllCollabVersions(documentId),
            };
          } catch (err: unknown) {
            console.error(`[Collab WS Lease/Ownership Error]:`, err);
            await redis.releaseDocumentLease(documentId, POD_ID).catch(() => undefined);
            return { status: 'ownership_failed' as const };
          }
        }

        try {
          const doc = await service.getDocument(documentId);
          const usedColors = new Set(Array.from(currentRoom).map((c) => c.color));
          const availableColor = USER_COLORS.find((col) => !usedColors.has(col));
          const color =
            availableColor || USER_COLORS[Math.floor(Math.random() * USER_COLORS.length)];

          const joinedClient: ClientMeta = {
            ws: socket,
            userId,
            userName,
            documentId,
            color,
            role: access.effectiveRole,
            isReadOnly: access.isReadOnly,
          };
          currentRoom.add(joinedClient);

          return {
            status: 'joined' as const,
            client: joinedClient,
            doc,
            comments: service.getComments(documentId),
            version: service.getCollabVersion(documentId, doc.mainEntryPath),
            collabEpoch: doc.collabEpoch || service.getCollabEpoch(documentId) || '',
            fileVersions: service.getAllCollabVersions(documentId),
          };
        } catch (err: unknown) {
          const error = err instanceof Error ? err.message : String(err);
          return { status: 'doc_error' as const, error };
        }
      });

      if (joinOutcome.status === 'closed') {
        return;
      }

      if (joinOutcome.status === 'lease_denied') {
        const { lease } = joinOutcome;
        const isAlreadyRelayed = Boolean(req.headers['x-scia-relayed-from']);
        if (
          !isAlreadyRelayed &&
          lease.ownerInternalUrl &&
          lease.ownerId !== POD_ID &&
          lease.ownerId !== 'redis-unavailable' &&
          lease.ownerId !== 'redis-error'
        ) {
          console.log(
            `[Collab WS Relay] Encaminhando conexão do documento ${documentId} para Pod Dono ${lease.ownerId} (${lease.ownerInternalUrl}).`
          );
          relayWebSocketToOwnerPod(
            socket,
            documentId,
            lease.ownerInternalUrl,
            rawToken,
            queryUserName
          );
          return;
        }

        console.warn(
          `[Collab WS Routing] Documento ${documentId} pertence ao Pod ${lease.ownerId}. Rejeitando conexão neste Pod (${POD_ID}) para evitar split-brain.`
        );
        sendJson(socket, {
          type: 'ERROR',
          code: 'POD_LEASE_HELD',
          message: `Sessão ativa hospedada no pod ${lease.ownerId}. Reconecte para roteamento.`,
        });
        socket.close(4009, 'Document Hosted On Another Pod');
        return;
      }

      if (joinOutcome.status === 'ownership_failed') {
        sendJson(socket, {
          type: 'ERROR',
          code: 'OWNERSHIP_FAILED',
          message: 'Falha ao assumir titularidade do documento.',
        });
        socket.close(1011, 'Ownership Acquisition Failed');
        return;
      }

      if (joinOutcome.status === 'doc_error') {
        sendJson(socket, { type: 'ERROR', message: joinOutcome.error });
        socket.close();
        return;
      }

      const {
        client,
        doc,
        comments,
        version: initialCollabVersion,
        collabEpoch: initialEpoch,
        fileVersions,
      } = joinOutcome;
      const { color } = client;

      if (!leaseHeartbeats.has(documentId)) {
        const hb = setInterval(async () => {
          const room = documentRooms.get(documentId);
          if (!room || room.size === 0) {
            clearInterval(hb);
            leaseHeartbeats.delete(documentId);
            return;
          }
          const renewed = await redis.renewDocumentLease(documentId, POD_ID, 15).catch(() => false);
          if (!renewed) {
            console.warn(
              `[Collab WS Fencing] Lease perdido no Pod ${POD_ID} para doc ${documentId}; revogando posse local.`
            );
            clearInterval(hb);
            leaseHeartbeats.delete(documentId);
            service.markOwnershipRevoked(documentId);
            await service.flushCheckpoint(documentId).catch((flushErr: unknown) => {
              console.warn(`[Collab WS Fencing] Checkpoint na revogação falhou:`, flushErr);
            });
            service.deleteActiveDoc(documentId);

            const staleClients = Array.from(room);
            documentRooms.delete(documentId);
            for (const c of staleClients) {
              if (c.ws.readyState === 1) {
                sendJson(c.ws, {
                  type: 'ERROR',
                  code: 'POD_LEASE_LOST',
                  message: 'Posse do documento expirada neste pod. Reconectando...',
                });
                c.ws.close(4009, 'Document Lease Lost');
              }
            }
          }
        }, 2000);
        leaseHeartbeats.set(documentId, hb);
      }

      console.log(`[Collab WS] 👤 ${userName} (${userId}) conectou ao documento ${documentId}`);

      socket.on('message', async (raw: RawData) => {
        try {
          const parsedJson: unknown = JSON.parse(raw.toString());
          const parsed = WsClientMessageSchema.safeParse(parsedJson);
          if (!parsed.success) {
            sendJson(socket, {
              type: 'ERROR',
              code: 'INVALID_PAYLOAD',
              message: 'Mensagem WebSocket inválida ou malformada.',
            });
            return;
          }

          const message = parsed.data;
          const activeDoc = await service.getDocument(documentId);
          const currentEpoch = activeDoc.collabEpoch || service.getCollabEpoch(documentId) || '';

          switch (message.type) {
            case 'PUSH_UPDATES': {
              if (client.isReadOnly) {
                sendJson(socket, {
                  type: 'ERROR',
                  code: 'FORBIDDEN',
                  message: 'Revisores em modo somente leitura não podem editar o texto.',
                });
                break;
              }

              const targetFile = message.file;
              const clientVersion = message.version;
              if (message.updates.length === 0) {
                break;
              }

              try {
                const result = await service.pushUpdates(
                  documentId,
                  targetFile,
                  clientVersion,
                  message.updates,
                  userId,
                  userName,
                  undefined,
                  message.epoch
                );

                // Sempre envia ao remetente a sequência contígua desde clientVersion para drenar unconfirmed
                const updatesForSender = service.getUpdatesSince(
                  documentId,
                  targetFile,
                  clientVersion
                );

                sendJson(socket, {
                  type: 'PULL_UPDATES_RESPONSE',
                  file: targetFile,
                  fromVersion: clientVersion,
                  version: result.newVersion,
                  epoch: result.collabEpoch,
                  updates: updatesForSender,
                  author: { userId, userName, color },
                  status: result.rebasedUpdates.length > 0 ? 'pending_debounce' : 'synced',
                });

                if (result.rebasedUpdates.length > 0) {
                  broadcastToRoom(
                    documentId,
                    {
                      type: 'PULL_UPDATES_RESPONSE',
                      file: targetFile,
                      fromVersion: result.fromVersion,
                      version: result.newVersion,
                      epoch: result.collabEpoch,
                      updates: result.rebasedUpdates,
                      author: { userId, userName, color },
                      status: 'pending_debounce',
                    },
                    socket
                  );
                }
              } catch (err: unknown) {
                if (err instanceof CollabOwnershipLostError) {
                  sendJson(socket, {
                    type: 'ERROR',
                    code: err.code,
                    message: err.message,
                  });
                  socket.close(4009, 'Pod Lease Lost');
                  break;
                }
                if (
                  err instanceof CollabEpochMismatchError ||
                  err instanceof CollabVersionOutOfSyncError
                ) {
                  const canonical = await service.getActiveFileContent(documentId, targetFile);
                  sendJson(socket, {
                    type: 'RESYNC_REQUIRED',
                    file: targetFile,
                    content: canonical.content,
                    version: canonical.version,
                    epoch: canonical.epoch,
                    reason: err.code,
                  });
                  break;
                }
                const errMsg = err instanceof Error ? err.message : String(err);
                sendJson(socket, {
                  type: 'ERROR',
                  code: 'PUSH_FAILED',
                  message: errMsg,
                });
              }
              break;
            }

            case 'PULL_UPDATES': {
              const targetFile = message.file || activeDoc.mainEntryPath;
              const clientVersion = message.version;
              if (message.epoch && message.epoch !== currentEpoch) {
                const canonical = await service.getActiveFileContent(documentId, targetFile);
                sendJson(socket, {
                  type: 'RESYNC_REQUIRED',
                  file: targetFile,
                  content: canonical.content,
                  version: canonical.version,
                  epoch: canonical.epoch,
                  reason: 'EPOCH_MISMATCH',
                });
                break;
              }

              try {
                const historyUpdates = service.getUpdatesSince(
                  documentId,
                  targetFile,
                  clientVersion
                );
                sendJson(socket, {
                  type: 'PULL_UPDATES_RESPONSE',
                  file: targetFile,
                  fromVersion: clientVersion,
                  version: service.getCollabVersion(documentId, targetFile),
                  epoch: currentEpoch,
                  updates: historyUpdates,
                });
              } catch (err: unknown) {
                if (err instanceof CollabVersionOutOfSyncError) {
                  const canonical = await service.getActiveFileContent(documentId, targetFile);
                  sendJson(socket, {
                    type: 'RESYNC_REQUIRED',
                    file: targetFile,
                    content: canonical.content,
                    version: canonical.version,
                    epoch: canonical.epoch,
                    reason: err.code,
                  });
                  break;
                }
                throw err;
              }
              break;
            }

            case 'REQUEST_RECONCILE': {
              const targetFile = message.file || activeDoc.mainEntryPath;
              const { content, version, epoch } = await service.getActiveFileContent(
                documentId,
                targetFile
              );
              sendJson(socket, {
                type: 'RECONCILE_SYNC',
                file: targetFile,
                content,
                version,
                epoch,
              });
              break;
            }

            case 'CURSOR_MOVE': {
              broadcastToRoom(
                documentId,
                {
                  type: 'CURSOR_UPDATE',
                  user: {
                    userId,
                    userName,
                    color,
                    position: message.position,
                    selectionStart: message.selectionStart,
                    selectionEnd: message.selectionEnd,
                    file: message.file || activeDoc.mainEntryPath,
                  },
                },
                socket
              );
              break;
            }

            case 'ADD_COMMENT': {
              const newComment = service.addComment(documentId, {
                id: message.comment.id || randomUUID(),
                documentId,
                file: message.comment.file || activeDoc.mainEntryPath,
                from: message.comment.from,
                to: message.comment.to,
                selectedText: message.comment.selectedText || '',
                userId,
                userName,
                userColor: color,
                content: message.comment.content,
                status: 'open',
                createdAt: new Date().toLocaleTimeString(),
                replies: [],
              });
              broadcastToRoom(documentId, {
                type: 'COMMENT_ADDED',
                comment: newComment,
              });
              break;
            }

            case 'REPLY_COMMENT': {
              const updated = service.replyComment(documentId, message.commentId, {
                id: randomUUID(),
                userId,
                userName,
                userColor: color,
                content: message.content,
                createdAt: new Date().toLocaleTimeString(),
              });
              if (updated) {
                broadcastToRoom(documentId, {
                  type: 'COMMENT_REPLIED',
                  comment: updated,
                });
              }
              break;
            }

            case 'RESOLVE_COMMENT': {
              const updated = service.resolveComment(documentId, message.commentId, message.status);
              if (updated) {
                broadcastToRoom(documentId, {
                  type: 'COMMENT_RESOLVED',
                  comment: updated,
                });
              }
              break;
            }

            case 'DELETE_COMMENT': {
              const existingComment = service
                .getComments(documentId)
                .find((c) => c.id === message.commentId);
              if (!existingComment) break;

              const isPrivileged = ['ADMIN', 'MANAGER', 'COORDINATOR'].includes(client.role);
              if (existingComment.userId !== client.userId && !isPrivileged) {
                sendJson(socket, {
                  type: 'ERROR',
                  code: 'FORBIDDEN',
                  message: 'Apenas o autor do comentário ou coordenadores podem excluí-lo.',
                });
                break;
              }

              const ok = service.deleteComment(documentId, message.commentId);
              if (ok) {
                broadcastToRoom(documentId, {
                  type: 'COMMENT_DELETED',
                  commentId: message.commentId,
                });
              }
              break;
            }

            case 'RESTORE_SNAPSHOT': {
              if (client.isReadOnly) {
                sendJson(socket, {
                  type: 'ERROR',
                  code: 'FORBIDDEN',
                  message: 'Permissão insuficiente para restaurar versão do documento.',
                });
                break;
              }

              try {
                const restored = await service.restoreSnapshot(documentId, message.snapshotId);
                const projectFiles = await service.listProjectFiles(documentId);
                broadcastToRoom(documentId, {
                  type: 'SNAPSHOT_RESTORED',
                  snapshot: restored,
                  version: restored.version,
                  collabVersion: 0,
                  collabEpoch: restored.collabEpoch || service.getCollabEpoch(documentId) || '',
                  content: restored.content,
                  files: projectFiles,
                  restoredBy: userName,
                  time: new Date().toLocaleTimeString(),
                });
              } catch (err: unknown) {
                const error = err instanceof Error ? err.message : String(err);
                sendJson(socket, {
                  type: 'ERROR',
                  code: 'RESTORE_FAILED',
                  message: error,
                });
              }
              break;
            }
          }
        } catch (err: unknown) {
          const error = err instanceof Error ? err.message : String(err);
          console.error('[Collab WS] Erro ao processar mensagem:', error);
        }
      });

      socket.on('close', async () => {
        const room = documentRooms.get(documentId);
        let becameEmpty = false;
        if (room) {
          room.delete(client);
          becameEmpty = room.size === 0;
        }

        if (becameEmpty) {
          try {
            await service.flushCheckpoint(documentId);
          } catch (err: unknown) {
            console.error(`[Collab WS] Falha ao persistir checkpoint final na desconexão:`, err);
          }
          await service.withDocumentLock(documentId, async () => {
            const latestRoom = documentRooms.get(documentId);
            if (!latestRoom || latestRoom.size === 0) {
              documentRooms.delete(documentId);
              const hb = leaseHeartbeats.get(documentId);
              if (hb) {
                clearInterval(hb);
                leaseHeartbeats.delete(documentId);
              }
              await redis.releaseDocumentLease(documentId).catch(console.error);
            }
          });
        }
        console.log(`[Collab WS] 🚪 ${userName} desconectou do documento ${documentId}`);

        broadcastToRoom(documentId, {
          type: 'COLLABORATOR_LEFT',
          userId,
          userName,
          collaborators: getDocumentClients(documentId).map((c) => ({
            userId: c.userId,
            userName: c.userName,
            color: c.color,
          })),
        });
      });

      sendJson(socket, {
        type: 'SYNC_INIT',
        document: doc,
        version: initialCollabVersion,
        collabEpoch: initialEpoch,
        fileVersions,
        comments,
        collaborators: getDocumentClients(documentId).map((c) => ({
          userId: c.userId,
          userName: c.userName,
          color: c.color,
        })),
      });

      broadcastToRoom(
        documentId,
        {
          type: 'COLLABORATOR_JOINED',
          user: { userId, userName, color },
          collaborators: getDocumentClients(documentId).map((c) => ({
            userId: c.userId,
            userName: c.userName,
            color: c.color,
          })),
        },
        socket
      );
    }
  );
};
