import { createHash, randomUUID } from 'node:crypto';
import { Text } from '@codemirror/state';
import { DocumentSnapshot, ProjectFile, SnapshotManifest } from '../documents.schema';
import { defaultDocumentsRepository, IDocumentsRepository } from '../documents.repository';
import { ActiveDocState, CollabEngineService } from './collab-engine.service';
import { ReviewCommentsService } from './review-comments.service';

export interface CheckpointTimersConfig {
  autosaveDebounceMs: number;
  autosaveMaxWaitMs: number;
  sessionIdleMs: number;
  sessionMaxWaitMs: number;
}

export interface FlushCheckpointOptions {
  forceSnapshot?: boolean;
  label?: string;
  savedBy?: string;
  reason?: string;
}

export interface PersistenceConfirmedEvent {
  documentId: string;
  version: number;
  snapshotId?: string;
  timestamp: number;
}

export interface SnapshotSavedEvent {
  documentId: string;
  snapshot: DocumentSnapshot;
}

const DEFAULT_TIMERS: CheckpointTimersConfig = {
  autosaveDebounceMs: 3000,
  autosaveMaxWaitMs: 15000,
  sessionIdleMs: 5 * 60 * 1000,
  sessionMaxWaitMs: 30 * 60 * 1000,
};

export class DocumentCheckpointService {
  private readonly timers: CheckpointTimersConfig;
  private readonly persistenceListeners = new Set<(event: PersistenceConfirmedEvent) => void>();
  private readonly snapshotListeners = new Set<(event: SnapshotSavedEvent) => void>();

  constructor(
    private readonly documentsRepository: IDocumentsRepository = defaultDocumentsRepository,
    private readonly collabEngine: CollabEngineService,
    private readonly commentsService: ReviewCommentsService,
    timers?: Partial<CheckpointTimersConfig>
  ) {
    this.timers = { ...DEFAULT_TIMERS, ...timers };
  }

  onPersistenceConfirmed(listener: (event: PersistenceConfirmedEvent) => void): () => void {
    this.persistenceListeners.add(listener);
    return () => {
      this.persistenceListeners.delete(listener);
    };
  }

  onSnapshotSaved(listener: (event: SnapshotSavedEvent) => void): () => void {
    this.snapshotListeners.add(listener);
    return () => {
      this.snapshotListeners.delete(listener);
    };
  }

  private emitPersistenceConfirmed(event: PersistenceConfirmedEvent): void {
    for (const listener of this.persistenceListeners) {
      listener(event);
    }
  }

  private emitSnapshotSaved(active: ActiveDocState | undefined, event: SnapshotSavedEvent): void {
    if (active?.onSnapshotSaved) {
      active.onSnapshotSaved(event.snapshot);
    }
    for (const listener of this.snapshotListeners) {
      listener(event);
    }
  }

  /**
   * Agenda separadamente:
   * 1) Autosave Durável silencioso (3s inativo / 15s contínuo) -> grava ProjectFile sem criar DocumentSnapshot;
   * 2) Snapshot Automático de Sessão (5 min inativo / 30 min contínuo) -> consolida 1 DocumentSnapshot por sessão.
   */
  scheduleCheckpoint(documentId: string, active: ActiveDocState): void {
    if (active.pendingOps > 0) {
      clearTimeout(active.debounceTimer);
      active.debounceTimer = setTimeout(() => {
        this.flushAutosave(documentId).catch((err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          console.warn(`[Autosave Warning] Flush do doc ${documentId}:`, message);
        });
      }, this.timers.autosaveDebounceMs);
      active.debounceTimer.unref?.();

      if (!active.maxWaitTimer) {
        active.maxWaitTimer = setTimeout(() => {
          this.flushAutosave(documentId).catch((err: unknown) => {
            const message = err instanceof Error ? err.message : String(err);
            console.warn(`[Autosave Warning] MaxWait do doc ${documentId}:`, message);
          });
        }, this.timers.autosaveMaxWaitMs);
        active.maxWaitTimer.unref?.();
      }
    }

    if (active.hasUnsnapshottedChanges) {
      clearTimeout(active.sessionIdleTimer);
      active.sessionIdleTimer = setTimeout(() => {
        this.flushCheckpoint(documentId, { reason: 'session_checkpoint' }).catch((err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          console.warn(`[Session Snapshot Warning] Idle do doc ${documentId}:`, message);
        });
      }, this.timers.sessionIdleMs);
      active.sessionIdleTimer.unref?.();

      if (!active.sessionMaxWaitTimer) {
        active.sessionMaxWaitTimer = setTimeout(() => {
          this.flushCheckpoint(documentId, { reason: 'session_checkpoint' }).catch(
            (err: unknown) => {
              const message = err instanceof Error ? err.message : String(err);
              console.warn(`[Session Snapshot Warning] MaxWait do doc ${documentId}:`, message);
            }
          );
        }, this.timers.sessionMaxWaitMs);
        active.sessionMaxWaitTimer.unref?.();
      }
    }
  }

  /**
   * Autosave Durável Silencioso (Estado 2 -> Estado 3):
   * Persiste Project.currentVersion (com fencing ownerGeneration) e ProjectFile no PostgreSQL
   * e emite PERSISTENCE_ACK, sem criar registro em DocumentSnapshot.
   */
  async flushAutosave(documentId: string): Promise<{ version: number } | null> {
    return this.collabEngine.withDocumentLock(documentId, async () => {
      const active = this.collabEngine.getActiveDoc(documentId);
      if (!active || active.pendingOps === 0) return null;

      clearTimeout(active.debounceTimer);
      active.debounceTimer = undefined;
      clearTimeout(active.maxWaitTimer);
      active.maxWaitTimer = undefined;
      active.firstPendingOpTime = undefined;

      const opsToFlush = active.pendingOps;
      const oldVersion = active.persistedVersion;
      const nextVersion = oldVersion + 1;
      const content = active.doc.toString();

      const secondaryFiles = this.collectDirtySecondaryFiles(active);

      console.log(
        `[PostgreSQL] 💾 Autosave silencioso do documento ${documentId} (Versão ${nextVersion}, ${opsToFlush} operações)...`
      );

      try {
        if (this.documentsRepository.saveCheckpoint) {
          await this.documentsRepository.saveCheckpoint({
            documentId,
            version: nextVersion,
            expectedOldVersion: oldVersion,
            ownerGeneration: active.ownerGeneration,
            mainEntryPath: active.mainEntryPath,
            mainContent: content,
            secondaryFiles,
          });
        } else {
          await this.documentsRepository.updateContent(documentId, content, nextVersion);
        }
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        if (message.includes('Conflict')) {
          console.warn(
            `[Concorrência / Fencing] ${message}. Descarregando doc ${documentId} da memória...`
          );
          active.pendingOps = 0;
          active.hasUnsnapshottedChanges = false;
          this.collabEngine.deleteActiveDoc(documentId);
          return null;
        }
        this.scheduleCheckpoint(documentId, active);
        throw err;
      }

      active.persistedVersion = nextVersion;
      active.content = content;
      active.pendingOps = Math.max(0, active.pendingOps - opsToFlush);
      active.dirtySecondaryFiles.clear();

      this.commentsService.persistAllComments(documentId);
      this.emitPersistenceConfirmed({
        documentId,
        version: nextVersion,
        timestamp: Date.now(),
      });

      return { version: nextVersion };
    });
  }

  /**
   * Materializa um DocumentSnapshot consolidado (com manifesto multi-arquivo JSONB):
   * - Em marcos de sessão (5 min inatividade, 30 min escrita contínua, fechamento da sala WS ou SIGTERM);
   * - Em versões manuais / nomeadas pelo autor (forceSnapshot: true, com suporte a { label? } mesmo quando pendingOps === 0).
   */
  async flushCheckpoint(
    documentId: string,
    options?: FlushCheckpointOptions
  ): Promise<DocumentSnapshot | null> {
    return this.collabEngine.withDocumentLock(documentId, async () => {
      const active = this.collabEngine.getActiveDoc(documentId);
      const cleanLabel = options?.label?.trim() ? options.label.trim().slice(0, 80) : undefined;
      const isManual = Boolean(options?.forceSnapshot || cleanLabel);
      const snapshotKind: SnapshotManifest['kind'] = isManual ? 'manual' : 'auto_session';
      const resolvedReason = cleanLabel
        ? `label:${cleanLabel}`
        : options?.reason
          ? options.reason
          : isManual
            ? 'manual'
            : 'session_checkpoint';

      // Caso 1: Documento ativo com operações ainda não persistidas em ProjectFile
      if (active && active.pendingOps > 0) {
        this.clearAllTimers(active);
        active.firstPendingOpTime = undefined;

        const opsToFlush = active.pendingOps;
        const oldVersion = active.persistedVersion;
        const nextVersion = oldVersion + 1;
        const content = active.doc.toString();
        const author = options?.savedBy || active.lastAuthor || 'Autor';
        const secondaryFiles = this.collectDirtySecondaryFiles(active);

        console.log(
          `[PostgreSQL] 📸 Persistindo Checkpoint + Snapshot do documento ${documentId} (Versão ${nextVersion}, ${opsToFlush} ops, motivo=${resolvedReason})...`
        );

        const dbFiles = await this.documentsRepository.listProjectFiles(documentId);
        const hotFiles = this.overlayHotContent(dbFiles, active, content);
        const manifest = this.buildManifest(
          documentId,
          nextVersion,
          active.mainEntryPath,
          hotFiles,
          cleanLabel,
          snapshotKind
        );

        const snapshot: DocumentSnapshot = {
          id: randomUUID(),
          documentId,
          version: nextVersion,
          content,
          savedBy: author,
          reason: resolvedReason,
          manifest,
          createdAt: new Date().toISOString(),
        };

        try {
          if (this.documentsRepository.saveCheckpoint) {
            await this.documentsRepository.saveCheckpoint({
              documentId,
              version: nextVersion,
              expectedOldVersion: oldVersion,
              ownerGeneration: active.ownerGeneration,
              mainEntryPath: active.mainEntryPath,
              mainContent: content,
              secondaryFiles,
              snapshot,
            });
          } else {
            await this.documentsRepository.updateContent(documentId, content, nextVersion);
            await this.documentsRepository.createSnapshot(snapshot);
          }
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          if (message.includes('Conflict')) {
            console.warn(
              `[Concorrência / Fencing] ${message}. Descarregando doc ${documentId} da memória...`
            );
            active.pendingOps = 0;
            active.hasUnsnapshottedChanges = false;
            this.collabEngine.deleteActiveDoc(documentId);
            return null;
          }
          this.scheduleCheckpoint(documentId, active);
          throw err;
        }

        active.persistedVersion = nextVersion;
        active.content = content;
        active.pendingOps = Math.max(0, active.pendingOps - opsToFlush);
        active.hasUnsnapshottedChanges = false;
        active.unsnapshottedOps = 0;
        active.dirtySecondaryFiles.clear();

        this.commentsService.persistAllComments(documentId);
        this.emitSnapshotSaved(active, { documentId, snapshot });
        this.emitPersistenceConfirmed({
          documentId,
          version: nextVersion,
          snapshotId: snapshot.id,
          timestamp: Date.now(),
        });

        return snapshot;
      }

      // Caso 2: Documento ativo cujos arquivos já foram salvos pelo autosave (pendingOps === 0),
      // mas possui mudanças de sessão ainda sem snapshot OU o autor pediu "Salvar Versão" manual
      if (active && (active.hasUnsnapshottedChanges || isManual)) {
        clearTimeout(active.sessionIdleTimer);
        active.sessionIdleTimer = undefined;
        clearTimeout(active.sessionMaxWaitTimer);
        active.sessionMaxWaitTimer = undefined;

        const content = active.doc.toString();
        const author = options?.savedBy || active.lastAuthor || 'Autor';
        const dbFiles = await this.documentsRepository.listProjectFiles(documentId);
        const hotFiles = this.overlayHotContent(dbFiles, active, content);
        const manifest = this.buildManifest(
          documentId,
          active.persistedVersion,
          active.mainEntryPath,
          hotFiles,
          cleanLabel,
          snapshotKind
        );

        const snapshot: DocumentSnapshot = {
          id: randomUUID(),
          documentId,
          version: active.persistedVersion,
          content,
          savedBy: author,
          reason: resolvedReason,
          manifest,
          createdAt: new Date().toISOString(),
        };

        await this.documentsRepository.createSnapshot(snapshot);
        active.hasUnsnapshottedChanges = false;
        active.unsnapshottedOps = 0;

        this.commentsService.persistAllComments(documentId);
        this.emitSnapshotSaved(active, { documentId, snapshot });
        this.emitPersistenceConfirmed({
          documentId,
          version: active.persistedVersion,
          snapshotId: snapshot.id,
          timestamp: Date.now(),
        });

        return snapshot;
      }

      // Caso 3: Documento frio (fora de activeDocs), mas autor solicitou versão manual/nomeada via REST
      if (!active && isManual) {
        const doc = await this.documentsRepository.findById(documentId);
        if (!doc) return null;
        const dbFiles = await this.documentsRepository.listProjectFiles(documentId);
        const manifest = this.buildManifest(
          documentId,
          doc.version,
          doc.mainEntryPath,
          dbFiles,
          cleanLabel,
          'manual'
        );

        const snapshot: DocumentSnapshot = {
          id: randomUUID(),
          documentId,
          version: doc.version,
          content: doc.content,
          savedBy: options?.savedBy || 'Autor',
          reason: resolvedReason,
          manifest,
          createdAt: new Date().toISOString(),
        };

        await this.documentsRepository.createSnapshot(snapshot);
        this.emitSnapshotSaved(undefined, { documentId, snapshot });
        this.emitPersistenceConfirmed({
          documentId,
          version: doc.version,
          snapshotId: snapshot.id,
          timestamp: Date.now(),
        });

        return snapshot;
      }

      return null;
    });
  }

  async restoreSnapshot(
    documentId: string,
    snapshotId: string
  ): Promise<DocumentSnapshot & { collabEpoch?: string }> {
    return this.collabEngine.withDocumentLock(documentId, async () => {
      const restored = await this.documentsRepository.restoreSnapshot(documentId, snapshotId);
      const active = this.collabEngine.getActiveDoc(documentId);
      let collabEpoch: string | undefined;

      if (active) {
        this.clearAllTimers(active);
        active.firstPendingOpTime = undefined;
        active.pendingOps = 0;
        active.hasUnsnapshottedChanges = false;
        active.unsnapshottedOps = 0;
        active.persistedVersion = restored.version;
        active.collabEpoch = randomUUID();
        collabEpoch = active.collabEpoch;
        active.content = restored.content;
        active.doc = Text.of(restored.content.split('\n'));
        active.baseVersion = 0;
        active.updates = [];
        active.filesCollab.clear();
        active.dirtySecondaryFiles.clear();
        active.lastActiveAt = Date.now();
      }

      return { ...restored, collabEpoch };
    });
  }

  async flushAllActiveDocs(): Promise<void> {
    const promises: Promise<unknown>[] = [];
    for (const docId of this.collabEngine.getAllActiveDocIds()) {
      const state = this.collabEngine.getActiveDoc(docId);
      if (state && (state.pendingOps > 0 || state.hasUnsnapshottedChanges)) {
        promises.push(this.flushCheckpoint(docId, { reason: 'session_checkpoint' }));
      }
    }
    await Promise.allSettled(promises);
  }

  async flushIdleDocsBeforeEviction(
    maxIdleMs: number,
    hasActiveRoom?: (documentId: string) => boolean
  ): Promise<void> {
    const now = Date.now();
    for (const docId of this.collabEngine.getAllActiveDocIds()) {
      if (hasActiveRoom?.(docId)) continue;
      const state = this.collabEngine.getActiveDoc(docId);
      if (
        state &&
        (state.pendingOps > 0 || state.hasUnsnapshottedChanges) &&
        now - state.lastActiveAt >= maxIdleMs
      ) {
        await this.flushCheckpoint(docId, { reason: 'session_checkpoint' }).catch(
          (err: unknown) => {
            console.warn(`[Eviction Flush Warning] doc ${docId}:`, err);
          }
        );
      }
    }
  }

  private clearAllTimers(active: ActiveDocState): void {
    clearTimeout(active.debounceTimer);
    active.debounceTimer = undefined;
    clearTimeout(active.maxWaitTimer);
    active.maxWaitTimer = undefined;
    clearTimeout(active.sessionIdleTimer);
    active.sessionIdleTimer = undefined;
    clearTimeout(active.sessionMaxWaitTimer);
    active.sessionMaxWaitTimer = undefined;
  }

  private collectDirtySecondaryFiles(
    active: ActiveDocState
  ): Array<{ path: string; content: string }> {
    const secondaryFiles: Array<{ path: string; content: string }> = [];
    for (const filePath of active.dirtySecondaryFiles) {
      const fileState = active.filesCollab.get(filePath);
      if (fileState) {
        secondaryFiles.push({
          path: filePath,
          content: fileState.doc.toString(),
        });
      }
    }
    return secondaryFiles;
  }

  private buildManifest(
    documentId: string,
    projectVersion: number,
    mainEntryPath: string,
    files: ProjectFile[],
    label: string | undefined,
    kind: SnapshotManifest['kind']
  ): SnapshotManifest {
    const manifestFiles = files.map((f) => ({
      path: f.path,
      type: (f.content !== null && f.content !== undefined ? 'text' : 'binary') as
        'text' | 'binary',
      sha256:
        f.contentHash ||
        (f.content ? createHash('sha256').update(f.content).digest('hex') : 'hash_unavailable'),
      storageKey: f.storageKey || undefined,
      content: f.content ?? undefined,
    }));

    return {
      schemaVersion: 1,
      projectId: documentId,
      projectVersion,
      mainEntryPath,
      ...(label ? { label } : {}),
      ...(kind ? { kind } : {}),
      files: manifestFiles,
    };
  }

  private overlayHotContent(
    dbFiles: ProjectFile[],
    active: ActiveDocState,
    mainContent: string
  ): ProjectFile[] {
    return dbFiles.map((file) => {
      if (file.path === active.mainEntryPath) {
        return {
          ...file,
          content: mainContent,
          sizeBytes: Buffer.byteLength(mainContent, 'utf-8'),
        };
      }
      const fileCollab = active.filesCollab.get(file.path);
      if (fileCollab) {
        const hotContent = fileCollab.doc.toString();
        return {
          ...file,
          content: hotContent,
          sizeBytes: Buffer.byteLength(hotContent, 'utf-8'),
        };
      }
      return file;
    });
  }
}
