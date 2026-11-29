import { createHash, randomUUID } from 'node:crypto';
import { Text } from '@codemirror/state';
import { DocumentSnapshot, ProjectFile, SnapshotManifest } from '../documents.schema';
import { defaultDocumentsRepository, IDocumentsRepository } from '../documents.repository';
import { ActiveDocState, CollabEngineService } from './collab-engine.service';
import { ReviewCommentsService } from './review-comments.service';

export class DocumentCheckpointService {
  constructor(
    private readonly documentsRepository: IDocumentsRepository = defaultDocumentsRepository,
    private readonly collabEngine: CollabEngineService,
    private readonly commentsService: ReviewCommentsService
  ) {}

  scheduleCheckpoint(documentId: string, active: ActiveDocState): void {
    clearTimeout(active.debounceTimer);
    active.debounceTimer = setTimeout(() => {
      this.flushCheckpoint(documentId).catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        console.warn(`[Checkpoint Warning] Flush do doc ${documentId}:`, message);
      });
    }, 3000);

    active.maxWaitTimer ??= setTimeout(() => {
      this.flushCheckpoint(documentId).catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        console.warn(`[Checkpoint Warning] MaxWait do doc ${documentId}:`, message);
      });
    }, 15000);
  }

  async flushCheckpoint(documentId: string): Promise<DocumentSnapshot | null> {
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
      const author = active.lastAuthor;

      console.log(
        `[PostgreSQL] 💾 Persistindo Checkpoint Snapshot atômico do documento ${documentId} (Versão ${nextVersion}, ${opsToFlush} operações)...`
      );

      // Envia para upsert apenas arquivos secundários que realmente tiveram edições em memória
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

      const dbFiles = await this.documentsRepository.listProjectFiles(documentId);
      const hotFiles = this.overlayHotContent(dbFiles, active, content);
      const manifestFiles = hotFiles.map((f) => ({
        path: f.path,
        type: (f.content !== null && f.content !== undefined ? 'text' : 'binary') as
          'text' | 'binary',
        sha256:
          f.contentHash ||
          (f.content ? createHash('sha256').update(f.content).digest('hex') : 'hash_unavailable'),
        storageKey: f.storageKey || undefined,
        content: f.content ?? undefined,
      }));

      const manifest: SnapshotManifest = {
        schemaVersion: 1,
        projectId: documentId,
        projectVersion: nextVersion,
        mainEntryPath: active.mainEntryPath,
        files: manifestFiles,
      };

      const snapshot: DocumentSnapshot = {
        id: randomUUID(),
        documentId,
        version: nextVersion,
        content,
        savedBy: author,
        reason: `checkpoint_${opsToFlush}_operacoes`,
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
          this.collabEngine.deleteActiveDoc(documentId);
          return null;
        }
        // Erro transitório: preserva persistedVersion/pendingOps e reagenda checkpoint
        this.scheduleCheckpoint(documentId, active);
        throw err;
      }

      // Só confirma avanço em memória após commit no banco
      active.persistedVersion = nextVersion;
      active.content = content;
      active.pendingOps = Math.max(0, active.pendingOps - opsToFlush);
      active.dirtySecondaryFiles.clear();

      this.commentsService.persistAllComments(documentId);
      if (active.onSnapshotSaved) {
        active.onSnapshotSaved(snapshot);
      }

      return snapshot;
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
        clearTimeout(active.debounceTimer);
        clearTimeout(active.maxWaitTimer);
        active.debounceTimer = undefined;
        active.maxWaitTimer = undefined;
        active.firstPendingOpTime = undefined;
        active.pendingOps = 0;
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
      if (state && state.pendingOps > 0) {
        promises.push(this.flushCheckpoint(docId));
      }
    }
    await Promise.allSettled(promises);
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
