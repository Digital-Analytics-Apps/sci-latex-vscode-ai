# Arquitetura Real do Editor SCIA (Auditada em 28/11/2026)

Este documento substitui o contexto histórico informal pelo mapeamento auditado diretamente no repositório (`frontend/`, `backend/`, `k8s/`, `docs/`), separando **confirmado no código**, **divergências entre ADR/Spec e código** e **lacunas abertas**.

## 1. Os três estados de versão/atualização (NUNCA confundir)

| Camada | Onde vive no código | Significado real | O que NÃO garante |
| :--- | :--- | :--- | :--- |
| **1. Versão sincronizada pelo `@codemirror/collab` (Cliente)** | `getSyncedVersion(state)` no `collabField` de cada `EditorState` em `fileStatesRef` (`CodeMirrorEditor.tsx`) | Última versão da autoridade já drenada via `receiveUpdates` neste `EditorState`. Alterações locais posteriores ficam em `sendableUpdates(state)` (`unconfirmed`). | Não indica que o update chegou ao pod dono nem que foi gravado no PostgreSQL. |
| **2. Atualização aceita pela autoridade no backend (RAM do Pod)** | `CollabEngineService.activeDocs` (`ActiveDocState`, `ActiveFileCollab`), versão OT `baseVersion + updates.length`, escopo `collabEpoch` (`collab-engine.service.ts`) | Pod ordenou, validou `collabEpoch`/janela, executou `rebaseUpdates` e aplicou ao `Text` em memória (`withDocumentLock`). | Não sobrevive a crash de pod, eviction ou destronamento antes do checkpoint; não é durabilidade em banco. |
| **3. Atualização efetivamente persistida no PostgreSQL (Durável)** | `Project.currentVersion` (`active.persistedVersion`), `ProjectFile.content`, `DocumentSnapshot` via `DocumentCheckpointService.flushCheckpoint` -> `PrismaDocumentsRepository.saveCheckpoint` | Estado atomicamente persistido no PostgreSQL com verificação de `ownerGeneration` e `expectedOldVersion`. | Não coincide numericamente com a versão OT (que inicia em `0` por época em RAM, enquanto `Project.currentVersion` é monotônica por checkpoint). |

### Consequência prática da separação
- Um usuário pode ver `PULL_UPDATES_RESPONSE` (Estado 2 confirmado -> Estado 1 atualizado) enquanto `active.pendingOps > 0` (Estado 3 ainda pendente).
- Se `resyncFileState` roda após troca de `collabEpoch` ou `RECONCILE_SYNC`, o Estado 1 é recriado do zero (`EditorState.create`), descartando `unconfirmed` ainda não aceitos no Estado 2.
- O backend emite `SNAPSHOT_SAVED` e `PERSISTENCE_ACK` (`documents.websocket.ts:306-317`) após o Estado 3, mas `useCollabWebSocket.ts:291` atualmente ignora `PERSISTENCE_ACK` (`break`) e `CollabEditorContext.tsx:428` atualiza `saveStatus = 'synced'` em `SNAPSHOT_SAVED`.

## 2. Mapa de componentes confirmado no código

### Frontend (`frontend/src/features/editor/`)
- `components/CodeMirrorEditor.tsx`: monta um único `EditorView` por `documentId`; mantém `fileStatesRef = Map<string, EditorState>`; troca abas via `view.setState(nextState)`; reconfigura opções via `Compartment`s; expõe callbacks imperativos `applyCollabUpdatesBatch` e `resyncFileState`.
- `extensions/collab/collabExtension.ts`: define `ackCollabPushEffect`, `collabSyncFacet` e `collabPushPlugin` (único ponto de `PUSH_UPDATES`, com `pushing` in-flight e timeout `PUSH_ACK_TIMEOUT_MS = 5000`).
- `extensions/config/createEditorExtensions.ts` e `editorCompartments.ts`: compõem `collab({ startVersion })` (sem `clientID` fixo), `StreamLanguage.define(stex)`, `latexFoldService`, `historyCompart`, `search`, `autocompletion`, `linter`s, `remoteCursorsField`, `commentsField`, temas e keymaps com `Prec`.
- `hooks/useCollabWebSocket.ts`: obtém ticket efêmero (`POST /documents/:documentId/ws-ticket`) com single-flight (`connectingInFlight` + `AbortController`), abre 1 único WS por aba, reconecta por rede apenas na transição `offline -> online` (`!wasOnline && isOnline`), gerencia backoff exponencial + jitter (até `30000ms`), para reconexão em `4001`, `4003`, `4004` (e limita `4009` em 10 tentativas), e despacha eventos para `CollabEditorContext`.
- `context/CollabEditorContext.tsx`: mantém `documentData`, `collabVersion`, `collabEpoch`, `fileCollabVersions`, `fileContents`, `saveStatus`, `comments`, auto-compile (`1500ms` debounce) e registro de listeners diretos.

### Backend (`backend/src/modules/documents/` e `backend/src/infra/redis/`)
- `documents.websocket.ts`: plugin `FastifyPluginAsyncZod` em `/ws/documents/:documentId`. Autentica via `ticket`, header `Authorization` ou cookie `accessToken`; autoriza via `service.checkDocumentAccess`; serializa checagem de sala vazia, lease Redis (TTL `15s`, heartbeat `2s`), ownership PG (`acquireDocumentOwnership`), hidratação e registro em `documentRooms` sob `withDocumentLock(documentId)`; valida mensagens com `WsClientMessageSchema` (`z.discriminatedUnion`); no `close` da última conexão, executa `flushCheckpoint` e revalida sala vazia sob lock antes de `releaseDocumentLease`.
- `services/collab-engine.service.ts`: `activeDocs`, `withDocumentLock`, `MAX_RETAINED_UPDATES = 500`, `CollabEpochMismatchError`, `CollabVersionOutOfSyncError`, `rebaseUpdates`, `syncSecondaryFileFromRest`, `evictInactiveDocs` (padrão `10 * 60 * 1000` ms, chamado a cada 5 min no plugin WS).
- `services/document-checkpoint.service.ts`: separa **Autosave silencioso** (`flushAutosave`: debounce `3000ms`, `maxWait` `15000ms` e `pendingOps >= 50` -> atualiza `ProjectFile` + `Project.currentVersion` sem criar `DocumentSnapshot`, emitindo `PERSISTENCE_ACK`) de **Snapshots Históricos** (`flushCheckpoint`: sessão inativa `5 min`, sessão contínua `30 min`, fechamento de sala WS, eviction, `SIGTERM`/`SIGINT` via `flushAllActiveDocs` quando `hasUnsnapshottedChanges === true`, ou versão manual/nomeada via `POST /documents/:id/flush` com `{ label? }`, inclusive quando `pendingOps === 0`) e `restoreSnapshot` (gira `collabEpoch`, zera `updates` e `baseVersion`).
- `documents.repository.ts`: `acquireOwnership` incrementa `ownerGeneration` atomicamente no Postgres; `saveCheckpoint` executa `UPDATE "Project" ... WHERE "id" = ... AND "ownerGeneration" = ... AND "currentVersion" = ...`, atualiza `ProjectFile` e cria `DocumentSnapshot` com manifesto JSONB.
- `services/review-comments.service.ts`: mantém `commentsMap` em memória, remapeia `from`/`to` com `ChangeDesc.mapPos` para qualquer arquivo alterado e persiste via repositório.

## 3. Divergências entre ADR-007 / Spec e a implementação atual

| Item em `adr-007` / `collaborative-editor-spec.md` | Estado real no código atual |
| :--- | :--- |
| Local Outbox no IndexedDB (`sci_latex_outbox` / `outboxDb.service.ts`) | **Ausente** no código (`frontend/src` não possui IndexedDB outbox; edições não confirmadas residem apenas em memória no `collabField` de cada `EditorState`). |
| Coordenação entre abas via Web Locks (`useDocumentTabLock`) | **Ausente** no código; cada aba cria seu próprio `clientID` aleatório via `collab({ startVersion })`. |
| `APPLY_DELTA` / `DELTA_BROADCAST` / `ACK_DELTA` | **Removido** do runtime; todo fluxo de texto usa apenas `@codemirror/collab` (`PUSH_UPDATES` / `PULL_UPDATES`). |
| `RECONCILE_SYNC` com diff por prefixo/sufixo preservando cursor | **Divergente**: `CollabEditorContext.handleReconcileSync` chama `resyncListenerRef` (`resyncFileState`), que recria o `EditorState` inteiro do arquivo. |
| `FILE_CONTENT_UPDATED` para sincronizar edição REST em tempo real | **Incompleto**: `useCollabWebSocket.ts` e `CollabEditorContext.tsx` escutam `FILE_CONTENT_UPDATED`, mas o backend (`ProjectFilesService.updateProjectFileContent`) apenas chama `syncSecondaryFileFromRest` e **não** faz broadcast WS. |
| `editorStateCache.ts` | Arquivo existe em `frontend/src/features/editor/services/editorStateCache.ts`, mas **não é importado** em nenhum módulo (código morto). |

## 4. Itens corrigidos na Fase 7 (29/11/2026) e pontos restantes de atenção

### Corrigido no código (Fase 7)
1. **Multi-pod com relay Pod-to-Pod + fail-closed + revogação de lease:**
   - `k8s/manifests/backend-cluster.yaml` expõe `POD_IP` (`status.podIP`) e `REDIS_FAIL_CLOSED="true"`.
   - `redis.service.ts` armazena `ownerUrl`, usa Lua atômico para `renewDocumentLease`/`releaseDocumentLease` e respeita `REDIS_FAIL_CLOSED` inclusive no `catch`.
   - `documents.websocket.ts` e `documents.controller.ts` fazem relay transparente para o Pod Dono (WS + REST quente), fecham socket se aquisição falhar e revogam posse imediatamente (`markOwnershipRevoked`, `flushCheckpoint`, `deleteActiveDoc`, `close(4009)`) se `renewDocumentLease` retornar `false`. `CollabEngineService.pushUpdates` rejeita escrita após revogação (`CollabOwnershipLostError`).
   - `useCollabWebSocket.ts` limita reconexões consecutivas `4009` (máx. 10).
2. **`resyncFileState` seguro e preservação de `unconfirmed`:**
   - `collabExtension.ts` adiciona `syncedDocField`, `syncedUpdatesAppliedEffect` e `rebaseUnconfirmedOverContent`.
   - `CodeMirrorEditor.tsx` e `CollabEditorContext.tsx` não sobrescrevem aba secundária ativa quando `resyncFileState` recebe `main.tex` com `clearAll = true`, preservam `unconfirmed` em troca de `collabEpoch`, usam conteúdo por arquivo em `SNAPSHOT_RESTORED` (`RawProjectFile.path` / `ProjectFile.name`) e priorizam `PULL_UPDATES` antes de reset em falha na mesma época.
3. **Abertura atômica de secundários, comentários e cache de lint:**
   - `GET /documents/:documentId/files/:fileId/content` (`ProjectFilesService.getProjectTextFileContent`) retorna `{ id, path, content, version, epoch }` sob `withDocumentLock`.
   - `commentsExtension.ts` preserva posições mapeadas via `mapPos` ao receber `setCommentsEffect`.
   - `lastGrammarResultRef` inclui `activeFile` na chave; código morto (`editorStateCache.ts`, `applyTextInsertOrDeleteAsCollab`) removido.
4. **Fencing SQL incondicional, `evictInactiveDocs` e REST->WS:**
   - `PrismaDocumentsRepository.saveCheckpoint` exige `ownerGeneration >= 0` e `expectedOldVersion > 0` sem fallback sem fencing.
   - `evictInactiveDocs` usa `withDocumentLock` e ignora documentos com sala WS ativa.
   - `syncSecondaryFileFromRest` avança `baseVersion` sem girar `collabEpoch` de `main.tex` e emite `FILE_CONTENT_UPDATED`.
5. **Duplo ACK na UI:**
   - `useCollabWebSocket.ts` e `CollabEditorContext.tsx` tratam `PERSISTENCE_ACK` para confirmar Estado 3 (`synced`) e aplicam `status: 'pending_debounce'` do `PULL_UPDATES_RESPONSE` para coautores.

### Pontos residuais a observar
- Recuperação offline **pós-`F5`** (entre recargas completas do navegador) continua marcada como `PROPOSTO` na ADR-007/Spec (a retenção de `unconfirmed` cobre offline dentro da sessão aberta).
- No backend, `npm run build` (`tsc`) possui 2 erros pré-existentes no módulo `projects` (`src/modules/projects/projects.service.ts` e `projects.service.test.ts`), sem relação com `documents`/`redis`.
