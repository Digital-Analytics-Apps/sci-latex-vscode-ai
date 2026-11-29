import { ChangeDesc } from '@codemirror/state';
import { CommentReply, ReviewComment } from '../documents.schema';
import { defaultDocumentsRepository, IDocumentsRepository } from '../documents.repository';

export class ReviewCommentsService {
  private readonly commentsMap: Map<string, ReviewComment[]> = new Map();

  constructor(
    private readonly documentsRepository: IDocumentsRepository = defaultDocumentsRepository
  ) {}

  async ensureLoaded(documentId: string): Promise<void> {
    if (!this.commentsMap.has(documentId)) {
      const persistedComments = await this.documentsRepository.listComments(documentId);
      this.commentsMap.set(documentId, persistedComments);
    }
  }

  getComments(documentId: string): ReviewComment[] {
    return this.commentsMap.get(documentId) || [];
  }

  addComment(documentId: string, comment: ReviewComment): ReviewComment {
    const list = this.commentsMap.get(documentId) || [];
    list.unshift(comment);
    this.commentsMap.set(documentId, list);
    this.documentsRepository.saveComment(comment).catch((err: unknown) => {
      const error = err instanceof Error ? err.message : String(err);
      console.warn(`[Comments Warning] Falha ao salvar comentário ${comment.id}:`, error);
    });
    return comment;
  }

  replyComment(documentId: string, commentId: string, reply: CommentReply): ReviewComment | null {
    const list = this.commentsMap.get(documentId) || [];
    const comm = list.find((c) => c.id === commentId);
    if (!comm) return null;
    comm.replies.push(reply);
    this.documentsRepository.updateComment(comm).catch((err: unknown) => {
      const error = err instanceof Error ? err.message : String(err);
      console.warn(
        `[Comments Warning] Falha ao atualizar reply no comentário ${commentId}:`,
        error
      );
    });
    return comm;
  }

  resolveComment(
    documentId: string,
    commentId: string,
    status: 'open' | 'resolved'
  ): ReviewComment | null {
    const list = this.commentsMap.get(documentId) || [];
    const comm = list.find((c) => c.id === commentId);
    if (!comm) return null;
    comm.status = status;
    this.documentsRepository.updateComment(comm).catch((err: unknown) => {
      const error = err instanceof Error ? err.message : String(err);
      console.warn(`[Comments Warning] Falha ao resolver comentário ${commentId}:`, error);
    });
    return comm;
  }

  deleteComment(documentId: string, commentId: string): boolean {
    const list = this.commentsMap.get(documentId) || [];
    const filtered = list.filter((c) => c.id !== commentId);
    this.commentsMap.set(documentId, filtered);
    this.documentsRepository.deleteComment(commentId).catch((err: unknown) => {
      const error = err instanceof Error ? err.message : String(err);
      console.warn(`[Comments Warning] Falha ao excluir comentário ${commentId}:`, error);
    });
    return filtered.length !== list.length;
  }

  remapCommentsOnUpdate(documentId: string, file: string, changes: ChangeDesc): void {
    const comments = this.commentsMap.get(documentId);
    if (!comments || comments.length === 0) return;

    for (const comment of comments) {
      if (comment.file === file) {
        comment.from = changes.mapPos(comment.from, 1);
        comment.to = changes.mapPos(comment.to, -1);
      }
    }
  }

  persistAllComments(documentId: string): void {
    const comments = this.commentsMap.get(documentId);
    if (!comments || comments.length === 0) return;

    for (const comment of comments) {
      this.documentsRepository.saveComment(comment).catch((err: unknown) => {
        const error = err instanceof Error ? err.message : String(err);
        console.warn(
          `[Comments Checkpoint Warning] Falha ao persistir comentário ${comment.id}:`,
          error
        );
      });
    }
  }

  evictDocument(documentId: string): void {
    this.commentsMap.delete(documentId);
  }
}
