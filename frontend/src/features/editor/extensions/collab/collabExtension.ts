import { ChangeSet, Facet, StateEffect, StateField, Text } from '@codemirror/state';
import { EditorView, ViewPlugin, ViewUpdate } from '@codemirror/view';
import { getClientID, getSyncedVersion, sendableUpdates, Update } from '@codemirror/collab';
import { ChangeSetJSON, CollabUpdateJSON } from '../../types/collab.types';

export interface CollabSyncConfig {
  onPush: (file: string, version: number, updates: CollabUpdateJSON[], epoch?: string) => boolean;
  isConnected: () => boolean;
  getActiveFile: () => string;
  getCollabEpoch: () => string | undefined;
}

export const ackCollabPushEffect = StateEffect.define<void>();
export const syncedUpdatesAppliedEffect = StateEffect.define<readonly Update[]>();

/**
 * Mantém o Text exato correspondente à última versão confirmada (getSyncedVersion(state))
 * para permitir rebase seguro de edições locais pendentes em troca de collabEpoch.
 */
export const syncedDocField = StateField.define<Text>({
  create(state) {
    return state.doc;
  },
  update(doc, tr) {
    for (const effect of tr.effects) {
      if (effect.is(syncedUpdatesAppliedEffect)) {
        let next = doc;
        for (const u of effect.value) {
          next = u.changes.apply(next);
        }
        return next;
      }
    }
    return doc;
  },
});

/**
 * Calcula o ChangeSet mínimo entre `oldText` e `newText` (prefixo/sufixo comum)
 * e remapeia as alterações locais não confirmadas para a nova base canônica.
 */
export function rebaseUnconfirmedOverContent(
  oldSyncedDoc: Text,
  pending: readonly Update[],
  newContent: string
): ChangeSet | null {
  if (!pending.length) return null;

  let composedLocal = ChangeSet.empty(oldSyncedDoc.length);
  for (const u of pending) {
    composedLocal = composedLocal.compose(u.changes);
  }
  if (composedLocal.empty) return null;

  const oldSyncedText = oldSyncedDoc.toString();
  if (oldSyncedText === newContent) {
    return composedLocal;
  }

  let start = 0;
  while (
    start < oldSyncedText.length &&
    start < newContent.length &&
    oldSyncedText[start] === newContent[start]
  ) {
    start++;
  }

  let oldEnd = oldSyncedText.length;
  let newEnd = newContent.length;
  while (oldEnd > start && newEnd > start && oldSyncedText[oldEnd - 1] === newContent[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }

  const serverDiff = ChangeSet.of(
    { from: start, to: oldEnd, insert: newContent.slice(start, newEnd) },
    oldSyncedText.length
  );
  const rebased = composedLocal.map(serverDiff);
  return rebased.empty ? null : rebased;
}

export const collabSyncFacet = Facet.define<CollabSyncConfig, CollabSyncConfig | null>({
  combine(values) {
    return values[values.length - 1] || null;
  },
});

const PUSH_ACK_TIMEOUT_MS = 5000;

class CollabPushPlugin {
  private pushing = false;
  private pushTimeoutId: ReturnType<typeof window.setTimeout> | null = null;

  constructor(private readonly view: EditorView) {}

  update(update: ViewUpdate): void {
    const config = this.view.state.facet(collabSyncFacet);
    if (!config) return;

    const hasAck = update.transactions.some((tr) =>
      tr.effects.some((effect) => effect.is(ackCollabPushEffect))
    );

    if (hasAck) {
      this.clearInFlight();
      this.tryPush(config);
      return;
    }

    if (update.docChanged) {
      this.tryPush(config);
    }
  }

  tryPush(config: CollabSyncConfig): void {
    if (this.pushing || !config.isConnected()) return;

    const updates = sendableUpdates(this.view.state);
    if (!updates.length) return;

    const clientID = getClientID(this.view.state);
    const ver = getSyncedVersion(this.view.state);
    const jsonUpdates: CollabUpdateJSON[] = updates.map((u) => ({
      clientID,
      changes: u.changes.toJSON() as ChangeSetJSON,
    }));

    this.pushing = true;
    this.clearTimeoutOnly();
    this.pushTimeoutId = window.setTimeout(() => {
      this.pushing = false;
      this.pushTimeoutId = null;
      const latestConfig = this.view.state.facet(collabSyncFacet);
      if (latestConfig) {
        this.tryPush(latestConfig);
      }
    }, PUSH_ACK_TIMEOUT_MS);

    const sent = config.onPush(config.getActiveFile(), ver, jsonUpdates, config.getCollabEpoch());
    if (!sent) {
      this.clearInFlight();
    }
  }

  private clearTimeoutOnly(): void {
    if (this.pushTimeoutId !== null) {
      window.clearTimeout(this.pushTimeoutId);
      this.pushTimeoutId = null;
    }
  }

  private clearInFlight(): void {
    this.pushing = false;
    this.clearTimeoutOnly();
  }

  destroy(): void {
    this.clearInFlight();
  }
}

export const collabPushPlugin = ViewPlugin.fromClass(CollabPushPlugin);
