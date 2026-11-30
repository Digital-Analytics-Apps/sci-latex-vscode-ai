import { randomUUID } from 'node:crypto';
import {
  ITemplatesRepository,
  PrismaTemplatesRepository,
} from '../../repositories/templates.repository';
import { parseLatexZip } from '../../utils/latex-zip-parser';
import { defaultDocumentsRepository, IDocumentsRepository } from './documents.repository';
import {
  ChangeSetJson,
  CommentReply,
  CompileDocumentOptions,
  Document,
  DocumentOperation,
  DocumentSnapshot,
  ProjectFile,
  ReviewComment,
} from './documents.schema';
import {
  CollabEngineService,
  CollabEpochMismatchError,
  CollabOwnershipLostError,
  CollabVersionOutOfSyncError,
  PushUpdatesResult,
} from './services/collab-engine.service';
import {
  CheckpointTimersConfig,
  DocumentCheckpointService,
  FlushCheckpointOptions,
  PersistenceConfirmedEvent,
  SnapshotSavedEvent,
} from './services/document-checkpoint.service';
import { LatexCompilerService } from './services/latex-compiler.service';
import {
  FileContentUpdatedEvent,
  MinioObjectStorage,
  ProjectFilesService,
} from './services/project-files.service';
import { ReviewCommentsService } from './services/review-comments.service';

export { CollabEpochMismatchError, CollabOwnershipLostError, CollabVersionOutOfSyncError };

export interface DocumentAccessResult {
  exists: boolean;
  allowed: boolean;
  isReadOnly: boolean;
  effectiveRole: string;
}

export class DocumentsService {
  private readonly commentsService: ReviewCommentsService;
  private readonly collabEngine: CollabEngineService;
  private readonly checkpointService: DocumentCheckpointService;
  private readonly filesService: ProjectFilesService;
  private readonly compilerService: LatexCompilerService;
  private readonly fileContentListeners = new Set<(event: FileContentUpdatedEvent) => void>();

  constructor(
    private readonly documentsRepository: IDocumentsRepository = defaultDocumentsRepository,
    private readonly templatesRepository: ITemplatesRepository = new PrismaTemplatesRepository(),
    deps?: {
      commentsService?: ReviewCommentsService;
      collabEngine?: CollabEngineService;
      checkpointService?: DocumentCheckpointService;
      checkpointTimers?: Partial<CheckpointTimersConfig>;
      filesService?: ProjectFilesService;
      compilerService?: LatexCompilerService;
    }
  ) {
    this.commentsService = deps?.commentsService ?? new ReviewCommentsService(documentsRepository);
    this.collabEngine =
      deps?.collabEngine ?? new CollabEngineService(documentsRepository, this.commentsService);
    this.checkpointService =
      deps?.checkpointService ??
      new DocumentCheckpointService(
        documentsRepository,
        this.collabEngine,
        this.commentsService,
        deps?.checkpointTimers
      );
    this.filesService =
      deps?.filesService ??
      new ProjectFilesService(
        documentsRepository,
        this.collabEngine,
        new MinioObjectStorage(),
        (event) => {
          for (const listener of this.fileContentListeners) {
            listener(event);
          }
        }
      );
    this.compilerService =
      deps?.compilerService ?? new LatexCompilerService(documentsRepository, this.collabEngine);
  }

  onFileContentUpdated(listener: (event: FileContentUpdatedEvent) => void): () => void {
    this.fileContentListeners.add(listener);
    return () => {
      this.fileContentListeners.delete(listener);
    };
  }

  onPersistenceConfirmed(listener: (event: PersistenceConfirmedEvent) => void): () => void {
    return this.checkpointService.onPersistenceConfirmed(listener);
  }

  onSnapshotSaved(listener: (event: SnapshotSavedEvent) => void): () => void {
    return this.checkpointService.onSnapshotSaved(listener);
  }

  async checkDocumentAccess(
    userId: string,
    userRole: string,
    documentId: string
  ): Promise<DocumentAccessResult> {
    const access = await this.documentsRepository.getProjectAccess(documentId, userId);
    if (!access.exists) {
      return { exists: false, allowed: false, isReadOnly: true, effectiveRole: userRole };
    }

    if (userRole === 'ADMIN' || userRole === 'MANAGER') {
      return { exists: true, allowed: true, isReadOnly: false, effectiveRole: userRole };
    }

    if (access.coordinatorId === userId || access.managerId === userId) {
      return { exists: true, allowed: true, isReadOnly: false, effectiveRole: userRole };
    }

    if (access.memberRole) {
      return {
        exists: true,
        allowed: true,
        isReadOnly: access.memberRole === 'REVIEWER' || userRole === 'REVIEWER',
        effectiveRole: access.memberRole,
      };
    }

    return { exists: true, allowed: false, isReadOnly: true, effectiveRole: userRole };
  }

  async getDocument(id: string): Promise<Document> {
    return this.collabEngine.getDocument(id);
  }

  getCollabEpoch(documentId: string): string | undefined {
    return this.collabEngine.getCollabEpoch(documentId);
  }

  getCollabVersion(documentId: string, file?: string): number {
    return this.collabEngine.getCollabVersion(documentId, file);
  }

  async getActiveFileContent(
    documentId: string,
    file?: string
  ): Promise<{ content: string; version: number; epoch: string }> {
    return this.collabEngine.getActiveFileContent(documentId, file);
  }

  getAllCollabVersions(documentId: string): Record<string, number> {
    return this.collabEngine.getAllCollabVersions(documentId);
  }

  setDocumentOwnerGeneration(documentId: string, generation: number): void {
    this.collabEngine.setDocumentOwnerGeneration(documentId, generation);
  }

  markOwnershipRevoked(documentId: string): void {
    this.collabEngine.markOwnershipRevoked(documentId);
  }

  deleteActiveDoc(documentId: string): void {
    this.collabEngine.deleteActiveDoc(documentId);
  }

  withDocumentLock<T>(documentId: string, fn: () => Promise<T>): Promise<T> {
    return this.collabEngine.withDocumentLock(documentId, fn);
  }

  async acquireDocumentOwnership(documentId: string): Promise<number> {
    return this.collabEngine.acquireDocumentOwnership(documentId);
  }

  getDocumentOwnerGeneration(documentId: string): number {
    return this.collabEngine.getDocumentOwnerGeneration(documentId);
  }

  async restoreSnapshot(
    documentId: string,
    snapshotId: string
  ): Promise<DocumentSnapshot & { collabEpoch?: string }> {
    return this.checkpointService.restoreSnapshot(documentId, snapshotId);
  }

  getUpdatesSince(
    documentId: string,
    file?: string,
    sinceVersion = 0
  ): Array<{ clientID: string; changes: ChangeSetJson }> {
    return this.collabEngine.getUpdatesSince(documentId, file, sinceVersion);
  }

  async listDocuments(): Promise<Document[]> {
    return this.documentsRepository.findAll();
  }

  async createDocument(
    title: string,
    templateId?: string,
    initialContent?: string
  ): Promise<Document> {
    const id = randomUUID();
    const finalContent = initialContent ?? '';

    let entryPath = 'main.tex';
    if (templateId) {
      const tpl = await this.templatesRepository.findById(templateId);
      if (!tpl) {
        throw new Error(`[DocumentsService] Template "${templateId}" não encontrado.`);
      }
      entryPath = tpl.mainEntryPath;
    }

    const doc: Document = {
      id,
      title,
      content: finalContent,
      mainEntryPath: entryPath,
      version: 1,
      updatedAt: new Date().toISOString(),
    };

    await this.documentsRepository.create(doc);

    await this.documentsRepository.createSnapshot({
      id: randomUUID(),
      documentId: id,
      version: 1,
      content: finalContent,
      savedBy: 'Sistema',
      reason: 'versao_inicial',
      createdAt: doc.updatedAt,
    });

    return doc;
  }

  async createDocumentFromZip(zipBuffer: Buffer, userTitle?: string): Promise<Document> {
    const parsed = parseLatexZip(zipBuffer);
    const id = randomUUID();
    const finalTitle = userTitle?.trim() || parsed.detectedTitle || 'Artigo Importado via ZIP';

    const doc: Document = {
      id,
      title: finalTitle,
      content: parsed.rootDoc.content,
      mainEntryPath: parsed.rootDoc.path,
      version: 1,
      updatedAt: new Date().toISOString(),
    };

    await this.documentsRepository.create(doc);

    await this.documentsRepository.createSnapshot({
      id: randomUUID(),
      documentId: id,
      version: 1,
      content: parsed.rootDoc.content,
      savedBy: 'Sistema',
      reason: 'versao_inicial',
      createdAt: doc.updatedAt,
    });

    for (const file of parsed.files) {
      if (!file.isBinary && file.content !== undefined) {
        await this.createProjectTextFile(id, file.path, file.content);
      } else if (file.isBinary && file.buffer) {
        await this.uploadProjectFile(id, file.path, file.buffer, file.mimeType);
      }
    }

    return doc;
  }

  async getHistory(documentId: string): Promise<{
    snapshots: DocumentSnapshot[];
    operations: DocumentOperation[];
  }> {
    const snapshots = await this.documentsRepository.getSnapshots(documentId);
    const operations = await this.documentsRepository.getOperations(documentId);
    return { snapshots, operations };
  }

  async pushUpdates(
    documentId: string,
    file: string,
    clientVersion: number,
    rawUpdates: Array<{ clientID: string; changes: ChangeSetJson | unknown }>,
    userId: string,
    userName: string,
    onSnapshotSaved?: (snapshot: DocumentSnapshot) => void,
    expectedEpoch?: string
  ): Promise<PushUpdatesResult> {
    const result = await this.collabEngine.pushUpdates(
      documentId,
      file,
      clientVersion,
      rawUpdates,
      userId,
      userName,
      onSnapshotSaved,
      expectedEpoch,
      (docId, active) => this.checkpointService.scheduleCheckpoint(docId, active)
    );

    if (result.shouldFlushImmediately) {
      await this.checkpointService.flushAutosave(documentId);
    }

    return result;
  }

  async flushAutosave(documentId: string): Promise<{ version: number } | null> {
    return this.checkpointService.flushAutosave(documentId);
  }

  async flushCheckpoint(
    documentId: string,
    options?: FlushCheckpointOptions
  ): Promise<DocumentSnapshot | null> {
    return this.checkpointService.flushCheckpoint(documentId, options);
  }

  async listProjectFiles(documentId: string): Promise<ProjectFile[]> {
    return this.filesService.listProjectFiles(documentId);
  }

  async uploadProjectFile(
    documentId: string,
    virtualPath: string,
    buffer: Buffer,
    mimeType: string
  ): Promise<ProjectFile> {
    return this.filesService.uploadProjectFile(documentId, virtualPath, buffer, mimeType);
  }

  async getProjectFileRaw(
    fileId: string,
    documentId?: string
  ): Promise<{ buffer: Buffer; mimeType: string; path: string }> {
    return this.filesService.getProjectFileRaw(fileId, documentId);
  }

  async createProjectTextFile(
    documentId: string,
    virtualPath: string,
    content = ''
  ): Promise<ProjectFile> {
    return this.filesService.createProjectTextFile(documentId, virtualPath, content);
  }

  async getProjectTextFileContent(
    documentId: string,
    fileId: string
  ): Promise<{
    id: string;
    path: string;
    content: string;
    version: number;
    epoch: string;
  } | null> {
    return this.filesService.getProjectTextFileContent(documentId, fileId);
  }

  async updateProjectFileContent(
    fileId: string,
    content: string,
    documentId?: string
  ): Promise<ProjectFile> {
    return this.filesService.updateProjectFileContent(fileId, content, documentId);
  }

  async deleteProjectFile(fileId: string, documentId?: string): Promise<void> {
    return this.filesService.deleteProjectFile(fileId, documentId);
  }

  async compileDocument(
    documentId: string,
    options?: Partial<CompileDocumentOptions>
  ): Promise<Buffer> {
    return this.compilerService.compileDocument(documentId, options);
  }

  getComments(documentId: string): ReviewComment[] {
    return this.commentsService.getComments(documentId);
  }

  addComment(documentId: string, comment: ReviewComment): ReviewComment {
    return this.commentsService.addComment(documentId, comment);
  }

  replyComment(documentId: string, commentId: string, reply: CommentReply): ReviewComment | null {
    return this.commentsService.replyComment(documentId, commentId, reply);
  }

  resolveComment(
    documentId: string,
    commentId: string,
    status: 'open' | 'resolved'
  ): ReviewComment | null {
    return this.commentsService.resolveComment(documentId, commentId, status);
  }

  deleteComment(documentId: string, commentId: string): boolean {
    return this.commentsService.deleteComment(documentId, commentId);
  }

  async flushAllActiveDocs(): Promise<void> {
    return this.checkpointService.flushAllActiveDocs();
  }

  async evictInactiveDocs(
    maxIdleMs = 10 * 60 * 1000,
    hasActiveRoom?: (documentId: string) => boolean
  ): Promise<number> {
    await this.checkpointService.flushIdleDocsBeforeEviction(maxIdleMs, hasActiveRoom);
    return this.collabEngine.evictInactiveDocs(maxIdleMs, hasActiveRoom);
  }

  getMemoryStats() {
    return this.collabEngine.getMemoryStats();
  }
}

export const defaultDocumentsService = new DocumentsService();
