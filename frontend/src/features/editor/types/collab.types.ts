import { ProjectFile, RawProjectFile } from './files.types';

export interface Collaborator {
  userId: string;
  userName: string;
  color: string;
  position?: number;
  file?: string;
}

export interface RemoteCursor {
  userId: string;
  userName: string;
  color: string;
  position: number;
  selectionStart?: number;
  selectionEnd?: number;
  lastActive: number;
  file?: string;
}

export interface DeltaOperation {
  type: 'insert' | 'delete';
  position: number;
  text?: string;
  length?: number;
  userId: string;
  userName: string;
  timestamp: number;
}

export type ChangeSetPartJSON = number | [number, ...string[]];
export type ChangeSetJSON = ChangeSetPartJSON[];

export interface CollabUpdateJSON {
  clientID: string;
  changes: ChangeSetJSON;
}

export interface CollabPushPayload {
  file: string;
  version: number;
  epoch?: string;
  updates: CollabUpdateJSON[];
}

export interface SnapshotFileEntry {
  path: string;
  type: 'text' | 'binary';
  sha256: string;
  storageKey?: string;
  content?: string;
}

export interface SnapshotManifest {
  schemaVersion: number;
  projectId: string;
  projectVersion: number;
  mainEntryPath: string;
  label?: string | null;
  kind?: 'initial' | 'auto_session' | 'manual' | 'release' | 'rollback';
  files: SnapshotFileEntry[];
}

export interface DocumentSnapshot {
  id: string;
  documentId: string;
  version: number;
  content: string;
  savedBy: string;
  reason: string;
  manifest?: SnapshotManifest;
  createdAt: string;
}

export interface PersistenceAckPayload {
  type: 'PERSISTENCE_ACK';
  snapshotId?: string;
  version: number;
  timestamp: number;
}

export interface SnapshotRestoredPayload {
  type: 'SNAPSHOT_RESTORED';
  snapshot: DocumentSnapshot;
  version: number;
  collabVersion?: number;
  collabEpoch?: string;
  content: string;
  files?: Array<ProjectFile | RawProjectFile>;
  restoredBy?: string;
  time?: string;
}

export interface DocumentData {
  id: string;
  title: string;
  content: string;
  mainEntryPath?: string;
  version: number;
  collabEpoch?: string;
  updatedAt: string;
}

export type SaveStatus = 'synced' | 'pending_debounce' | 'saving' | 'offline';

export interface CommentReply {
  id: string;
  userId: string;
  userName: string;
  userColor: string;
  content: string;
  createdAt: string;
}

export interface ReviewComment {
  id: string;
  documentId: string;
  file: string;
  from: number;
  to: number;
  selectedText: string;
  userId: string;
  userName: string;
  userColor: string;
  content: string;
  status: 'open' | 'resolved';
  createdAt: string;
  replies: CommentReply[];
}

export interface WsAuthorMeta {
  userId: string;
  userName: string;
  color: string;
}

export type ServerWsMessage =
  | {
      type: 'SYNC_INIT';
      document: DocumentData;
      version: number;
      collabEpoch: string;
      fileVersions?: Record<string, number>;
      comments?: ReviewComment[];
      collaborators: Collaborator[];
    }
  | {
      type: 'PULL_UPDATES_RESPONSE';
      file: string;
      fromVersion: number;
      version: number;
      epoch: string;
      updates: CollabUpdateJSON[];
      author?: WsAuthorMeta;
      status?: 'pending_debounce' | 'synced';
    }
  | {
      type: 'RESYNC_REQUIRED';
      file: string;
      content: string;
      version: number;
      epoch: string;
      reason?: string;
    }
  | {
      type: 'RECONCILE_SYNC';
      file: string;
      content: string;
      version: number;
      epoch?: string;
    }
  | {
      type: 'COLLABORATOR_JOINED';
      user: WsAuthorMeta;
      collaborators: Collaborator[];
    }
  | {
      type: 'COLLABORATOR_LEFT';
      userId: string;
      userName: string;
      collaborators: Collaborator[];
    }
  | {
      type: 'CURSOR_UPDATE';
      user: {
        userId: string;
        userName: string;
        color: string;
        position: number;
        selectionStart?: number;
        selectionEnd?: number;
        file?: string;
      };
    }
  | {
      type: 'SNAPSHOT_SAVED';
      snapshot: DocumentSnapshot;
      version: number;
      time: string;
    }
  | PersistenceAckPayload
  | SnapshotRestoredPayload
  | {
      type: 'COMMENT_ADDED';
      comment: ReviewComment;
    }
  | {
      type: 'COMMENT_REPLIED' | 'COMMENT_RESOLVED';
      comment: ReviewComment;
    }
  | {
      type: 'COMMENT_DELETED';
      commentId: string;
    }
  | {
      type: 'FILE_CONTENT_UPDATED';
      file: string;
      content: string;
      version: number;
      epoch: string;
    }
  | {
      type: 'ERROR';
      code?: string;
      message: string;
    };

export type ClientWsMessage =
  | {
      type: 'PUSH_UPDATES';
      file: string;
      version: number;
      epoch?: string;
      updates: CollabUpdateJSON[];
    }
  | {
      type: 'PULL_UPDATES';
      file?: string;
      version: number;
      epoch?: string;
    }
  | {
      type: 'REQUEST_RECONCILE';
      file?: string;
    }
  | {
      type: 'CURSOR_MOVE';
      file?: string;
      position: number;
      selectionStart?: number;
      selectionEnd?: number;
    }
  | {
      type: 'ADD_COMMENT';
      comment: {
        id?: string;
        documentId?: string;
        file?: string;
        from: number;
        to: number;
        selectedText: string;
        content: string;
      };
    }
  | {
      type: 'REPLY_COMMENT';
      commentId: string;
      content: string;
    }
  | {
      type: 'RESOLVE_COMMENT';
      commentId: string;
      status: 'open' | 'resolved';
    }
  | {
      type: 'DELETE_COMMENT';
      commentId: string;
    }
  | {
      type: 'RESTORE_SNAPSHOT';
      snapshotId: string;
    };
