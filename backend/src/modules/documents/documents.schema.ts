import { z } from 'zod';

export const DocumentSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  content: z.string(),
  mainEntryPath: z.string().min(1),
  version: z.number().int().nonnegative(),
  collabEpoch: z.string().min(1).optional(),
  ownerGeneration: z.number().int().nonnegative().optional(),
  updatedAt: z.string(),
});

export type Document = z.infer<typeof DocumentSchema>;

export const DeltaOperationSchema = z.object({
  type: z.enum(['insert', 'delete']),
  position: z.number().int().nonnegative(),
  text: z.string().optional(),
  length: z.number().int().positive().optional(),
  userId: z.string(),
  userName: z.string(),
  timestamp: z.number().default(() => Date.now()),
});

export type DeltaOperation = z.infer<typeof DeltaOperationSchema>;

export const DocumentOperationSchema = z.object({
  id: z.string(),
  documentId: z.string(),
  userId: z.string(),
  userName: z.string(),
  type: z.enum(['insert', 'delete']),
  position: z.number(),
  text: z.string().optional(),
  length: z.number().optional(),
  timestamp: z.number(),
});

export type DocumentOperation = z.infer<typeof DocumentOperationSchema>;

export const ChangeSetPartSchema = z.union([
  z.number().int().nonnegative(),
  z.tuple([z.number().int().nonnegative()]).rest(z.string()),
]);

export const ChangeSetJsonSchema = z.array(ChangeSetPartSchema);

export type ChangeSetJson = z.infer<typeof ChangeSetJsonSchema>;

export const CollabUpdateSchema = z.object({
  clientID: z.string().min(1),
  changes: ChangeSetJsonSchema,
});

export type CollabUpdate = z.infer<typeof CollabUpdateSchema>;

export const PushUpdatesSchema = z.object({
  file: z.string().min(1),
  version: z.number().int().nonnegative(),
  epoch: z.string().min(1).optional(),
  updates: z.array(CollabUpdateSchema),
});

export type PushUpdates = z.infer<typeof PushUpdatesSchema>;

export const WsClientMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('PUSH_UPDATES'),
    file: z.string().min(1),
    version: z.number().int().nonnegative(),
    epoch: z.string().min(1).optional(),
    updates: z.array(CollabUpdateSchema),
  }),
  z.object({
    type: z.literal('PULL_UPDATES'),
    file: z.string().min(1).optional(),
    version: z.number().int().nonnegative(),
    epoch: z.string().min(1).optional(),
  }),
  z.object({
    type: z.literal('REQUEST_RECONCILE'),
    file: z.string().min(1).optional(),
  }),
  z.object({
    type: z.literal('CURSOR_MOVE'),
    file: z.string().min(1).optional(),
    position: z.number().int().nonnegative(),
    selectionStart: z.number().int().nonnegative().optional(),
    selectionEnd: z.number().int().nonnegative().optional(),
  }),
  z.object({
    type: z.literal('ADD_COMMENT'),
    comment: z.object({
      id: z.string().min(1).optional(),
      file: z.string().min(1).optional(),
      from: z.number().int().nonnegative(),
      to: z.number().int().nonnegative(),
      selectedText: z.string().optional(),
      content: z.string().min(1),
    }),
  }),
  z.object({
    type: z.literal('REPLY_COMMENT'),
    commentId: z.string().min(1),
    content: z.string().min(1),
  }),
  z.object({
    type: z.literal('RESOLVE_COMMENT'),
    commentId: z.string().min(1),
    status: z.enum(['open', 'resolved']),
  }),
  z.object({
    type: z.literal('DELETE_COMMENT'),
    commentId: z.string().min(1),
  }),
  z.object({
    type: z.literal('RESTORE_SNAPSHOT'),
    snapshotId: z.string().min(1),
  }),
]);

export type WsClientMessage = z.infer<typeof WsClientMessageSchema>;

export const SnapshotFileEntrySchema = z.object({
  path: z.string(),
  type: z.string(),
  sha256: z.string(),
  storageKey: z.string().nullable().optional(),
  content: z.string().nullable().optional(),
});

export type SnapshotFileEntry = z.infer<typeof SnapshotFileEntrySchema>;

export const SnapshotManifestSchema = z.object({
  schemaVersion: z.number().int().default(1),
  projectId: z.string(),
  projectVersion: z.number().int(),
  mainEntryPath: z.string(),
  label: z.string().max(120).nullable().optional(),
  kind: z.enum(['initial', 'auto_session', 'manual', 'release', 'rollback']).optional(),
  files: z.array(SnapshotFileEntrySchema),
});

export type SnapshotManifest = z.infer<typeof SnapshotManifestSchema>;

export const DocumentSnapshotSchema = z.object({
  id: z.string(),
  documentId: z.string(),
  version: z.number(),
  content: z.string(),
  manifest: SnapshotManifestSchema.nullable().optional(),
  savedBy: z.string(),
  reason: z.string().default('checkpoint_debounce'),
  createdAt: z.string(),
});

export type DocumentSnapshot = z.infer<typeof DocumentSnapshotSchema>;

// Schemas para Rotas REST
export const GetDocumentParamsSchema = z.object({
  documentId: z.string(),
});

export const UpdateDocumentTitleBodySchema = z.object({
  title: z.string().min(1),
});

export const FlushDocumentBodySchema = z.object({
  label: z.string().trim().max(80).optional(),
});

export type FlushDocumentBody = z.infer<typeof FlushDocumentBodySchema>;

export const CreateDocumentBodySchema = z.object({
  title: z.string().min(1),
  templateId: z.string().optional(),
  initialContent: z.string().optional(),
});

export const ProjectFileSchema = z.object({
  id: z.string(),
  documentId: z.string(),
  path: z.string(),
  fileType: z.string(),
  mimeType: z.string(),
  sizeBytes: z.number(),
  storageKey: z.string().nullable(),
  content: z.string().nullable().optional(),
  contentHash: z.string().nullable().optional(),
  createdAt: z.string(),
});

export type ProjectFile = z.infer<typeof ProjectFileSchema>;

export const FileParamsSchema = z.object({
  documentId: z.string(),
  fileId: z.string(),
});

export const UpdateFileContentBodySchema = z.object({
  content: z.string(),
});

export const CreateFileBodySchema = z.object({
  path: z.string().min(1),
  content: z.string().default(''),
});

export const CompileDocumentBodySchema = z.object({
  engine: z.enum(['pdflatex', 'xelatex', 'lualatex']).default('pdflatex'),
  draftMode: z.boolean().default(false),
  stopOnError: z.boolean().default(false),
});

export type CompileDocumentOptions = z.infer<typeof CompileDocumentBodySchema>;

export const CommentReplySchema = z.object({
  id: z.string(),
  userId: z.string(),
  userName: z.string(),
  userColor: z.string(),
  content: z.string(),
  createdAt: z.string(),
});

export type CommentReply = z.infer<typeof CommentReplySchema>;

export const ReviewCommentSchema = z.object({
  id: z.string(),
  documentId: z.string(),
  file: z.string(),
  from: z.number().int().nonnegative(),
  to: z.number().int().nonnegative(),
  selectedText: z.string(),
  userId: z.string(),
  userName: z.string(),
  userColor: z.string(),
  content: z.string(),
  status: z.enum(['open', 'resolved']),
  createdAt: z.string(),
  replies: z.array(CommentReplySchema).default([]),
});

export type ReviewComment = z.infer<typeof ReviewCommentSchema>;
