# Desempenho, testes e observabilidade no SCIA

## Desempenho do editor

- Usar `viewport`/`visibleRanges` para limitar trabalho visual quando aplicável.
- Aproveitar atualização incremental: `commentsField` e `remoteCursorsField` já mapeiam offsets em `tr.docChanged` via `tr.changes.mapPos(...)` quando não há substituição completa pelo effect.
- Evitar trabalho síncrono caro por tecla: `onDocContentChange` usa debounce de `250ms`; `grammarLinterSource` usa debounce de `2500ms` e cache por texto mascarado.
- Medições DOM para alinhamento da sidebar de comentários (`useCommentLayoutPositions.ts`) usam debounce (`150ms`) e `requestAnimationFrame` no scroll; evitar leituras repetidas de `getBoundingClientRect` fora desse fluxo (ou migrar para `EditorView.requestMeasure` se necessário).
- Não criar `EditorView` em troca de abas (usar `Map<string, EditorState>` + `view.setState`) nem recriar extensões estáticas por render.

## Métricas sugeridas para o editor/colaboração

Separar explicitamente métricas dos **3 estados** (Cliente OT vs. Autoridade RAM vs. PostgreSQL):

- quantidade e tempo de permanência de `sendableUpdates(state)` (`unconfirmed`) no cliente;
- distância entre `getSyncedVersion(state)` (cliente) e `baseVersion + updates.length` (RAM da autoridade);
- taxa de `rebaseUpdates`, `EPOCH_MISMATCH`, `VERSION_OUT_OF_SYNC`, `RESYNC_REQUIRED` e `4009` (`POD_LEASE_HELD`);
- `pendingOps`, idade desde `firstPendingOpTime` e latência de `saveCheckpoint` até PostgreSQL;
- falhas de renovação de lease Redis (`renewDocumentLease === false`) e `[Fencing Token Conflict]`;
- `CollabEngineService.getMemoryStats()` e `getLiveWebSocketStats()`, sem registrar conteúdo textual sensível do artigo em logs.

## Estratégia de testes (estado atual vs. lacunas)

### O que já existe no repositório
- **Frontend (`frontend/src/features/editor/extensions/collab/__tests__/collabExtension.test.ts`):** testa lock `in-flight` de `collabPushPlugin`, dreno após `receiveUpdates` + `ackCollabPushEffect`, e `clientID` distintos entre instâncias.
- **Backend (`backend/src/modules/documents/documents.service.test.ts`):** testa `pushUpdates` sequencial, `rebaseUpdates` concorrente, remapeamento de comentários em arquivo raiz e secundário, `flushCheckpoint`, fencing (`ownerGeneration`), manifesto multi-arquivo, rollback (`restoreSnapshot`), mutex por documento (`Promise.all`), rejeição por `collabEpoch`/`clientVersion`, preservação de `persistedVersion`/`pendingOps` em erro transitório e anti-IDOR.
- **Backend (`backend/src/modules/documents/__tests__/documents.protocol.test.ts`):** testa `WsClientMessageSchema` e `checkDocumentAccess` (`REVIEWER` vs `AUTHOR` vs não-membro).

### Cobertura adicional necessária (lacunas identificadas)
- **Unitários / Frontend:**
  - `resyncFileState` com `clearAll = true` quando a aba ativa é secundária;
  - `applyCollabUpdatesBatch` em gap (`fromVersion > syncedVer`), slice parcial (`fromVersion < syncedVer`) e mismatch de `collabEpoch`;
  - `commentsField` e `remoteCursorsField` com `tr.changes.mapPos`;
  - `prepareLatexForLint` preservando offsets UTF-16.
- **Integração WebSocket / Multi-pod / Persistência:**
  - fluxo WS completo (`SYNC_INIT` -> `PUSH_UPDATES` -> `PULL_UPDATES_RESPONSE` -> `PULL_UPDATES` -> `PERSISTENCE_ACK`);
  - deduplicação após perda de ACK devolvendo sequência contígua;
  - compactação além de `MAX_RETAINED_UPDATES = 500` disparando `RESYNC_REQUIRED` para cliente atrasado;
  - comportamento quando `renewDocumentLease` retorna `false`, quando Redis falha, e quando `ownerGeneration === 0`;
  - `evictInactiveDocs` concorrente com `pushUpdates` ou com sala ativa ociosa.

## Critérios de aceitação

- Nenhum update confirmado é aplicado duas vezes (`receiveUpdates` + sequência contígua).
- Atualizações locais em `unconfirmed` não desaparecem silenciosamente em reconexão ou troca de aba.
- Cliente fora da janela `[baseVersion..currentVersion]` recebe `RESYNC_REQUIRED` explícito sem corromper aba secundária ativa.
- Pod que perdeu lease/ownership não aceita updates em RAM nem grava checkpoint no PostgreSQL.
- Checkpoint obsoleto (`ownerGeneration` ou `expectedOldVersion` divergente) nunca sobrescreve conteúdo mais novo.
- UI não confunde "aceito em RAM pela autoridade" com "persistido no PostgreSQL".

## Fontes

- System Guide: https://codemirror.net/docs/guide/
- Collaborative Example: https://codemirror.net/examples/collab/
