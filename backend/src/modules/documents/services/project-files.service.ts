import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  deleteFromMinio,
  getFromMinio,
  getInternalMinioUrl,
  uploadToMinio,
} from '../../../infra/minio';
import { ProjectFile } from '../documents.schema';
import { defaultDocumentsRepository, IDocumentsRepository } from '../documents.repository';
import { CollabEngineService } from './collab-engine.service';

export interface IObjectStorage {
  upload(key: string, buffer: Buffer, mimeType: string): Promise<void>;
  download(key: string): Promise<{ buffer: Buffer; contentType: string }>;
  remove(key: string): Promise<void>;
  getInternalUrl(key: string): string;
}

export class MinioObjectStorage implements IObjectStorage {
  async upload(key: string, buffer: Buffer, mimeType: string): Promise<void> {
    await uploadToMinio(key, buffer, mimeType);
  }
  async download(key: string): Promise<{ buffer: Buffer; contentType: string }> {
    return getFromMinio(key);
  }
  async remove(key: string): Promise<void> {
    await deleteFromMinio(key);
  }
  getInternalUrl(key: string): string {
    return getInternalMinioUrl(key);
  }
}

export interface FileContentUpdatedEvent {
  documentId: string;
  file: string;
  content: string;
  version: number;
  epoch: string;
}

export class ProjectFilesService {
  constructor(
    private readonly documentsRepository: IDocumentsRepository = defaultDocumentsRepository,
    private readonly collabEngine: CollabEngineService,
    private readonly objectStorage: IObjectStorage = new MinioObjectStorage(),
    private readonly onFileContentUpdated?: (event: FileContentUpdatedEvent) => void
  ) {}

  private normalizeAndValidatePath(virtualPath: string): string {
    const normalized = path.posix.normalize(virtualPath).replace(/^\/+/, '');
    if (
      !normalized ||
      normalized === '.' ||
      normalized.startsWith('..') ||
      path.isAbsolute(normalized)
    ) {
      throw new Error(`[SecurityError] Caminho de arquivo inválido: "${virtualPath}"`);
    }
    return normalized;
  }

  private classifyFileType(cleanPath: string, includeImages: boolean): string {
    const ext = cleanPath.split('.').pop()?.toLowerCase() || '';
    if (includeImages && ['png', 'jpg', 'jpeg', 'gif', 'svg'].includes(ext)) return 'image';
    if (ext === 'bib') return 'bib';
    if (['sty', 'cls'].includes(ext)) return 'style';
    if (ext === 'tex') return 'tex';
    return 'other';
  }

  async listProjectFiles(documentId: string): Promise<ProjectFile[]> {
    const dbFiles = await this.documentsRepository.listProjectFiles(documentId);
    const active = this.collabEngine.getActiveDoc(documentId);
    if (!active) return dbFiles;

    return dbFiles.map((file) => {
      if (file.path === active.mainEntryPath) {
        const mainContent = active.doc.toString();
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

  async uploadProjectFile(
    documentId: string,
    virtualPath: string,
    buffer: Buffer,
    mimeType: string
  ): Promise<ProjectFile> {
    const cleanPath = this.normalizeAndValidatePath(virtualPath);
    const fileType = this.classifyFileType(cleanPath, true);

    const fileId = randomUUID();
    const sha256 = createHash('sha256').update(buffer).digest('hex');
    const filename = cleanPath.split('/').pop() || 'file';
    const storageKey = `projects/${documentId}/assets/${sha256}-${filename}`;

    await this.objectStorage.upload(storageKey, buffer, mimeType);

    const projectFile: ProjectFile = {
      id: fileId,
      documentId,
      path: cleanPath,
      fileType,
      mimeType,
      sizeBytes: buffer.length,
      contentHash: sha256,
      storageKey,
      createdAt: new Date().toISOString(),
    };

    return this.documentsRepository.saveProjectFile(projectFile);
  }

  async getProjectFileRaw(
    fileId: string,
    documentId?: string
  ): Promise<{ buffer: Buffer; mimeType: string; path: string }> {
    const file = documentId
      ? await this.documentsRepository.findProjectFileByIdAndDocument(documentId, fileId)
      : await this.documentsRepository.findProjectFileById(fileId);

    if (!file?.storageKey) {
      throw new Error(`Arquivo ${fileId} não encontrado`);
    }

    const { buffer, contentType } = await this.objectStorage.download(file.storageKey);
    return {
      buffer,
      mimeType: file.mimeType || contentType,
      path: file.path,
    };
  }

  async createProjectTextFile(
    documentId: string,
    virtualPath: string,
    content = ''
  ): Promise<ProjectFile> {
    const cleanPath = this.normalizeAndValidatePath(virtualPath);
    const fileType = this.classifyFileType(cleanPath, false);

    const fileId = randomUUID();
    const sha256 = createHash('sha256').update(content, 'utf-8').digest('hex');
    const projectFile: ProjectFile = {
      id: fileId,
      documentId,
      path: cleanPath,
      fileType,
      mimeType: fileType === 'tex' ? 'text/x-tex' : 'text/plain',
      sizeBytes: Buffer.byteLength(content, 'utf-8'),
      contentHash: sha256,
      storageKey: null,
      content,
      createdAt: new Date().toISOString(),
    };

    return this.documentsRepository.saveProjectFile(projectFile);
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
    return this.collabEngine.withDocumentLock(documentId, async () => {
      const doc = await this.collabEngine.getDocument(documentId);
      const files = await this.listProjectFiles(documentId);
      const file = files.find((f) => f.id === fileId);
      if (!file) return null;

      return {
        id: file.id,
        path: file.path,
        content: file.content || '',
        version: this.collabEngine.getCollabVersion(documentId, file.path),
        epoch: doc.collabEpoch || this.collabEngine.getCollabEpoch(documentId) || '',
      };
    });
  }

  async updateProjectFileContent(
    fileId: string,
    content: string,
    documentId?: string
  ): Promise<ProjectFile> {
    const updated = documentId
      ? await this.documentsRepository.updateProjectFileContentForDocument(
          documentId,
          fileId,
          content
        )
      : await this.documentsRepository.updateProjectFileContent(fileId, content);

    if (!updated) {
      throw new Error(`Arquivo ${fileId} não encontrado no documento`);
    }

    // Sincroniza estado quente em memória se o documento estiver ativo e notifica sala WS
    const synced = await this.collabEngine.withDocumentLock(updated.documentId, async () => {
      return this.collabEngine.syncSecondaryFileFromRest(updated.documentId, updated.path, content);
    });

    if (synced) {
      this.onFileContentUpdated?.({
        documentId: updated.documentId,
        file: updated.path,
        content,
        version: synced.version,
        epoch: synced.epoch,
      });
    }

    return updated;
  }

  async deleteProjectFile(fileId: string, documentId?: string): Promise<void> {
    const file = documentId
      ? await this.documentsRepository.findProjectFileByIdAndDocument(documentId, fileId)
      : await this.documentsRepository.findProjectFileById(fileId);
    if (!file) return;

    if (file.storageKey) {
      try {
        await this.objectStorage.remove(file.storageKey);
      } catch (err: unknown) {
        console.warn(`[MinIO] Falha ao deletar objeto ${file.storageKey}:`, err);
      }
    }

    if (documentId) {
      await this.documentsRepository.deleteProjectFileForDocument(documentId, fileId);
    } else {
      await this.documentsRepository.deleteProjectFile(fileId);
    }
  }
}
