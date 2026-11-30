import { randomUUID } from 'node:crypto';
import { ChangeSet, Text } from '@codemirror/state';
import { rebaseUpdates, Update } from '@codemirror/collab';
import { ChangeSetJson, Document, DocumentSnapshot } from '../documents.schema';
import { defaultDocumentsRepository, IDocumentsRepository } from '../documents.repository';
import { ReviewCommentsService } from './review-comments.service';

export const MAX_RETAINED_UPDATES = 500;

export class CollabEpochMismatchError extends Error {
  readonly code = 'EPOCH_MISMATCH' as const;
  constructor(message: string) {
    super(message);
    this.name = 'CollabEpochMismatchError';
  }
}

export class CollabVersionOutOfSyncError extends Error {
  readonly code = 'VERSION_OUT_OF_SYNC' as const;
  constructor(message: string) {
    super(message);
    this.name = 'CollabVersionOutOfSyncError';
  }
}

export class CollabOwnershipLostError extends Error {
  readonly code = 'POD_LEASE_LOST' as const;
  constructor(message: string) {
    super(message);
    this.name = 'CollabOwnershipLostError';
  }
}

export interface ActiveFileCollab {
  doc: Text;
  baseVersion: number;
  updates: Update[];
}

export interface ActiveDocState {
  mainEntryPath: string;
  content: string;
  doc: Text;
  persistedVersion: number;
  collabEpoch: string;
  ownerGeneration: number;
  baseVersion: number;
  updates: Update[];
  filesCollab: Map<string, ActiveFileCollab>;
  dirtySecondaryFiles: Set<string>;
  pendingOps: number;
  hasUnsnapshottedChanges?: boolean;
  unsnapshottedOps?: number;
  debounceTimer?: NodeJS.Timeout;
  maxWaitTimer?: NodeJS.Timeout;
  sessionIdleTimer?: NodeJS.Timeout;
  sessionMaxWaitTimer?: NodeJS.Timeout;
  firstPendingOpTime?: number;
  lastAuthor: string;
  lastActiveAt: number;
  ownershipRevoked?: boolean;
  onSnapshotSaved?: (snapshot: DocumentSnapshot) => void;
}

export interface PushUpdatesResult {
  fromVersion: number;
  rebasedUpdates: Array<{ clientID: string; changes: ChangeSetJson }>;
  newVersion: number;
  collabEpoch: string;
  docContent: string;
  shouldFlushImmediately: boolean;
}

export class CollabEngineService {
  private readonly activeDocs: Map<string, ActiveDocState> = new Map();
  private readonly docLocks: Map<string, Promise<unknown>> = new Map();

  constructor(
    private readonly documentsRepository: IDocumentsRepository = defaultDocumentsRepository,
    private readonly commentsService: ReviewCommentsService = new ReviewCommentsService(
      documentsRepository
    )
  ) {}

  async withDocumentLock<T>(documentId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.docLocks.get(documentId) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(fn);
    const tail = run.then(
      () => undefined,
      () => undefined
    );
    this.docLocks.set(documentId, tail);

    try {
      return await run;
    } finally {
      if (this.docLocks.get(documentId) === tail) {
        this.docLocks.delete(documentId);
      }
    }
  }

  getActiveDoc(documentId: string): ActiveDocState | undefined {
    return this.activeDocs.get(documentId);
  }

  deleteActiveDoc(documentId: string): void {
    const active = this.activeDocs.get(documentId);
    if (active) {
      clearTimeout(active.debounceTimer);
      clearTimeout(active.maxWaitTimer);
      clearTimeout(active.sessionIdleTimer);
      clearTimeout(active.sessionMaxWaitTimer);
      this.activeDocs.delete(documentId);
    }
  }

  getAllActiveDocIds(): string[] {
    return Array.from(this.activeDocs.keys());
  }

  async getDocument(id: string): Promise<Document> {
    const doc = await this.documentsRepository.findById(id);
    if (!doc) {
      throw new Error(`Documento ${id} não encontrado`);
    }
    await this.commentsService.ensureLoaded(id);

    const active = this.activeDocs.get(id);
    if (active) {
      active.lastActiveAt = Date.now();
      return {
        ...doc,
        content: active.doc.toString(),
        version: active.persistedVersion,
        collabEpoch: active.collabEpoch,
        ownerGeneration: active.ownerGeneration,
      };
    }

    const collabEpoch = randomUUID();
    const textDoc = Text.of(doc.content.split('\n'));
    this.activeDocs.set(id, {
      mainEntryPath: doc.mainEntryPath,
      content: doc.content,
      doc: textDoc,
      persistedVersion: doc.version,
      collabEpoch,
      ownerGeneration: doc.ownerGeneration ?? 0,
      baseVersion: 0,
      updates: [],
      filesCollab: new Map(),
      dirtySecondaryFiles: new Set(),
      pendingOps: 0,
      debounceTimer: undefined,
      maxWaitTimer: undefined,
      firstPendingOpTime: undefined,
      lastAuthor: 'Sistema',
      lastActiveAt: Date.now(),
    });

    return {
      ...doc,
      collabEpoch,
    };
  }

  getCollabEpoch(documentId: string): string | undefined {
    return this.activeDocs.get(documentId)?.collabEpoch;
  }

  getCollabVersion(documentId: string, file?: string): number {
    const active = this.activeDocs.get(documentId);
    if (!active) return 0;
    const targetFile = file || active.mainEntryPath;
    if (targetFile === active.mainEntryPath) {
      return active.baseVersion + active.updates.length;
    }
    const fileCollab = active.filesCollab.get(targetFile);
    return fileCollab ? fileCollab.baseVersion + fileCollab.updates.length : 0;
  }

  async getActiveFileContent(
    documentId: string,
    file?: string
  ): Promise<{ content: string; version: number; epoch: string }> {
    const doc = await this.getDocument(documentId);
    const active = this.activeDocs.get(documentId)!;
    active.lastActiveAt = Date.now();
    const targetFile = file || doc.mainEntryPath;

    if (targetFile === doc.mainEntryPath) {
      return {
        content: active.doc.toString(),
        version: active.baseVersion + active.updates.length,
        epoch: active.collabEpoch,
      };
    }

    const fileCollab = active.filesCollab.get(targetFile);
    if (fileCollab) {
      return {
        content: fileCollab.doc.toString(),
        version: fileCollab.baseVersion + fileCollab.updates.length,
        epoch: active.collabEpoch,
      };
    }

    const projectFiles = await this.documentsRepository.listProjectFiles(documentId);
    const found = projectFiles.find((f) => f.path === targetFile);
    return {
      content: found?.content || '',
      version: 0,
      epoch: active.collabEpoch,
    };
  }

  getAllCollabVersions(documentId: string): Record<string, number> {
    const active = this.activeDocs.get(documentId);
    if (!active) return {};
    const versions: Record<string, number> = {
      [active.mainEntryPath]: active.baseVersion + active.updates.length,
    };
    for (const [filePath, fileState] of active.filesCollab.entries()) {
      versions[filePath] = fileState.baseVersion + fileState.updates.length;
    }
    return versions;
  }

  setDocumentOwnerGeneration(documentId: string, generation: number): void {
    const active = this.activeDocs.get(documentId);
    if (active) {
      active.ownerGeneration = Math.max(active.ownerGeneration, generation);
      active.ownershipRevoked = false;
    }
  }

  markOwnershipRevoked(documentId: string): void {
    const active = this.activeDocs.get(documentId);
    if (active) {
      active.ownershipRevoked = true;
    }
  }

  async acquireDocumentOwnership(documentId: string): Promise<number> {
    const generation = await this.documentsRepository.acquireOwnership(documentId);
    this.setDocumentOwnerGeneration(documentId, generation);
    return generation;
  }

  getDocumentOwnerGeneration(documentId: string): number {
    return this.activeDocs.get(documentId)?.ownerGeneration ?? 0;
  }

  getUpdatesSince(
    documentId: string,
    file?: string,
    sinceVersion = 0
  ): Array<{ clientID: string; changes: ChangeSetJson }> {
    const active = this.activeDocs.get(documentId);
    if (!active) return [];
    active.lastActiveAt = Date.now();
    const targetFile = file || active.mainEntryPath;
    const isMain = targetFile === active.mainEntryPath;
    const fileCollab = isMain ? null : active.filesCollab.get(targetFile);
    const baseVersion = isMain ? active.baseVersion : (fileCollab?.baseVersion ?? 0);
    const list = isMain ? active.updates : (fileCollab?.updates ?? []);
    const headVersion = baseVersion + list.length;

    if (sinceVersion < baseVersion || sinceVersion > headVersion) {
      throw new CollabVersionOutOfSyncError(
        `Versão solicitada (${sinceVersion}) fora da janela retida [${baseVersion}..${headVersion}] para "${targetFile}".`
      );
    }

    return list.slice(sinceVersion - baseVersion).map((u: Update) => ({
      clientID: u.clientID,
      changes: u.changes.toJSON() as ChangeSetJson,
    }));
  }

  syncSecondaryFileFromRest(
    documentId: string,
    filePath: string,
    content: string
  ): { version: number; epoch: string } | null {
    const active = this.activeDocs.get(documentId);
    if (!active) return null;
    active.lastActiveAt = Date.now();
    if (filePath === active.mainEntryPath) {
      const nextBase = active.baseVersion + active.updates.length + 1;
      active.doc = Text.of(content.split('\n'));
      active.content = content;
      active.updates = [];
      active.baseVersion = nextBase;
      active.collabEpoch = randomUUID();
      return { version: nextBase, epoch: active.collabEpoch };
    }

    const existing = active.filesCollab.get(filePath);
    const nextBase = existing ? existing.baseVersion + existing.updates.length + 1 : 1;
    active.filesCollab.set(filePath, {
      doc: Text.of(content.split('\n')),
      baseVersion: nextBase,
      updates: [],
    });
    active.dirtySecondaryFiles.delete(filePath);
    return { version: nextBase, epoch: active.collabEpoch };
  }

  async pushUpdates(
    documentId: string,
    file: string,
    clientVersion: number,
    rawUpdates: Array<{ clientID: string; changes: ChangeSetJson | unknown }>,
    _userId: string,
    userName: string,
    onSnapshotSaved?: (snapshot: DocumentSnapshot) => void,
    expectedEpoch?: string,
    scheduleCheckpoint?: (documentId: string, active: ActiveDocState) => void
  ): Promise<PushUpdatesResult> {
    return this.withDocumentLock(documentId, async () => {
      let active = this.activeDocs.get(documentId);
      if (!active) {
        await this.getDocument(documentId);
        active = this.activeDocs.get(documentId)!;
      }

      if (active.ownershipRevoked) {
        throw new CollabOwnershipLostError(
          `Posse do documento ${documentId} foi revogada neste pod.`
        );
      }

      if (expectedEpoch && expectedEpoch !== active.collabEpoch) {
        throw new CollabEpochMismatchError(
          `Época colaborativa expirada (${expectedEpoch} !== ${active.collabEpoch}).`
        );
      }

      if (onSnapshotSaved) {
        active.onSnapshotSaved = onSnapshotSaved;
      }

      const isMain = file === active.mainEntryPath;
      let fileCollab: ActiveFileCollab | undefined;
      if (!isMain) {
        fileCollab = active.filesCollab.get(file);
        if (!fileCollab) {
          const projectFiles = await this.documentsRepository.listProjectFiles(documentId);
          const targetFileObj = projectFiles.find((f) => f.path === file);
          const initialContent = targetFileObj?.content || '';
          fileCollab = {
            doc: Text.of(initialContent.split('\n')),
            baseVersion: 0,
            updates: [],
          };
          active.filesCollab.set(file, fileCollab);
        }
      }

      let targetDoc = isMain ? active.doc : fileCollab!.doc;
      const targetUpdates = isMain ? active.updates : fileCollab!.updates;
      const baseVersion = isMain ? active.baseVersion : fileCollab!.baseVersion;
      const currentVersion = baseVersion + targetUpdates.length;

      if (clientVersion < baseVersion || clientVersion > currentVersion) {
        throw new CollabVersionOutOfSyncError(
          `[CollabVersionOutOfSync] clientVersion=${clientVersion} fora da janela [${baseVersion}..${currentVersion}] no arquivo ${file}.`
        );
      }

      if (!rawUpdates.length) {
        return {
          fromVersion: currentVersion,
          rebasedUpdates: [],
          newVersion: currentVersion,
          collabEpoch: active.collabEpoch,
          docContent: targetDoc.toString(),
          shouldFlushImmediately: false,
        };
      }

      let received: Update[] = rawUpdates.map((u) => ({
        clientID: u.clientID,
        changes: ChangeSet.fromJSON(u.changes),
      }));

      if (clientVersion < currentVersion) {
        const historicalUpdates = targetUpdates.slice(clientVersion - baseVersion);
        try {
          received = [...rebaseUpdates(received, historicalUpdates)];
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          console.warn(
            `[Collab Rebase Warning] Incompatibilidade no rebase do arquivo ${file} (clientVer: ${clientVersion}, serverVer: ${currentVersion}):`,
            message
          );
          throw new Error(
            `[CollabRebaseConflict] Desalinhamento de versão: recarregue o documento.`,
            { cause: err }
          );
        }
      }

      if (received.length === 0) {
        return {
          fromVersion: currentVersion,
          rebasedUpdates: [],
          newVersion: currentVersion,
          collabEpoch: active.collabEpoch,
          docContent: targetDoc.toString(),
          shouldFlushImmediately: false,
        };
      }

      const prevVersion = currentVersion;
      let pushedCount = 0;
      try {
        for (const update of received) {
          targetUpdates.push(update);
          pushedCount++;
          targetDoc = update.changes.apply(targetDoc);
          this.commentsService.remapCommentsOnUpdate(documentId, file, update.changes);
        }
      } catch (err: unknown) {
        for (let i = 0; i < pushedCount; i++) {
          targetUpdates.pop();
        }
        const message = err instanceof Error ? err.message : String(err);
        console.warn(
          `[Collab Apply Warning] Falha ao aplicar ChangeSet no arquivo ${file}:`,
          message
        );
        throw new Error(
          `[CollabApplyConflict] Incompatibilidade de tamanho ao aplicar alterações no documento.`,
          { cause: err }
        );
      }

      // Compacta janela retida de updates se exceder o teto em memória
      if (targetUpdates.length > MAX_RETAINED_UPDATES) {
        const excess = targetUpdates.length - MAX_RETAINED_UPDATES;
        targetUpdates.splice(0, excess);
        if (isMain) {
          active.baseVersion += excess;
        } else {
          fileCollab!.baseVersion += excess;
        }
      }

      const finalContent = targetDoc.toString();
      if (isMain) {
        active.doc = targetDoc;
        active.content = finalContent;
      } else {
        fileCollab!.doc = targetDoc;
        active.dirtySecondaryFiles.add(file);
      }

      active.pendingOps += pushedCount;
      active.hasUnsnapshottedChanges = true;
      active.unsnapshottedOps = (active.unsnapshottedOps ?? 0) + pushedCount;
      active.lastAuthor = userName;
      active.lastActiveAt = Date.now();
      if (!active.firstPendingOpTime) {
        active.firstPendingOpTime = Date.now();
      }

      const newVersion =
        (isMain ? active.baseVersion : fileCollab!.baseVersion) + targetUpdates.length;
      const shouldFlushImmediately = active.pendingOps >= 50;

      if (scheduleCheckpoint) {
        scheduleCheckpoint(documentId, active);
      }

      return {
        fromVersion: prevVersion,
        rebasedUpdates: received.map((u) => ({
          clientID: u.clientID,
          changes: u.changes.toJSON() as ChangeSetJson,
        })),
        newVersion,
        collabEpoch: active.collabEpoch,
        docContent: finalContent,
        shouldFlushImmediately,
      };
    });
  }

  async evictInactiveDocs(
    maxIdleMs = 10 * 60 * 1000,
    hasActiveRoom?: (documentId: string) => boolean
  ): Promise<number> {
    const now = Date.now();
    let evictedCount = 0;
    const docIds = Array.from(this.activeDocs.keys());
    for (const docId of docIds) {
      if (hasActiveRoom?.(docId)) continue;
      await this.withDocumentLock(docId, async () => {
        if (hasActiveRoom?.(docId)) return;
        const state = this.activeDocs.get(docId);
        if (
          state &&
          state.pendingOps === 0 &&
          !state.hasUnsnapshottedChanges &&
          now - state.lastActiveAt >= maxIdleMs
        ) {
          clearTimeout(state.debounceTimer);
          clearTimeout(state.maxWaitTimer);
          clearTimeout(state.sessionIdleTimer);
          clearTimeout(state.sessionMaxWaitTimer);
          this.activeDocs.delete(docId);
          this.commentsService.evictDocument(docId);
          evictedCount++;
        }
      });
    }
    return evictedCount;
  }

  getMemoryStats() {
    let pendingCheckpoints = 0;
    let totalPendingOps = 0;
    for (const state of this.activeDocs.values()) {
      if (state.pendingOps > 0) {
        pendingCheckpoints++;
        totalPendingOps += state.pendingOps;
      }
    }
    return {
      activeDocumentsCount: this.activeDocs.size,
      pendingCheckpointsCount: pendingCheckpoints,
      totalPendingOps,
    };
  }
}
