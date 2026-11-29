# Colaboração OT com @codemirror/collab

## O que a biblioteca fornece

`@codemirror/collab` (`^6.1.1` no SCIA, frontend e backend) fornece scaffolding para edição colaborativa baseada em Operational Transformation com autoridade central. Não é servidor pronto, não define transporte de rede e não substitui persistência, autenticação, autorização, ownership ou política de retenção.

API central usada no SCIA (`@codemirror/collab` + `@codemirror/state`):

- `collab({ startVersion, clientID, sharedEffects })`
- `sendableUpdates(state)`
- `receiveUpdates(state, updates)`
- `getSyncedVersion(state)`
- `getClientID(state)`
- `rebaseUpdates(updates, over)`

`Update` inclui `changes` (`ChangeSet`), `clientID` e, opcionalmente, `effects` quando `sharedEffects` está habilitado.

## Invariantes internas confirmadas na implementação instalada

Inspecionado em `@codemirror/collab`:

1. **`collabField` não ignora `Transaction.remote.of(true)`:** ele só reconhece a annotation interna `collabReceive` emitida por `receiveUpdates()`. Qualquer outra transação com alterações de documento é tratada como edição local e adicionada a `unconfirmed` sem avançar `version`.
2. **`receiveUpdates` confirma updates próprios por pareamento posicional de `clientID`:** compara `unconfirmed[own].clientID == update.clientID` sequencialmente.
   - Se duas abas/clientes usarem o mesmo `clientID` (ex.: `userId`), edições da outra aba serão confundidas com confirmação própria e ignoradas.
   - Se o servidor responder `updates: []` após deduplicar um reenvio em `rebaseUpdates`, `unconfirmed` no cliente **nunca é drenado** e `getSyncedVersion(state)` trava. O servidor precisa retornar a sequência contígua desde `clientVersion`.
3. **Serialização:** `ChangeSet` é serializado via `changes.toJSON()` (`Array<number | [number, ...string[]]>`) e reconstruído no receptor com `ChangeSet.fromJSON(...)`.

## Distinção obrigatória dos 3 estados no SCIA

Ao depurar ou revisar colaboração no SCIA, separar sempre:

1. **Versão sincronizada pelo `@codemirror/collab` (`getSyncedVersion(state)`):** estado local do `collabField` por arquivo no navegador. Edições locais ainda em `sendableUpdates(state)` estão **à frente** dessa versão e ainda não foram confirmadas.
2. **Atualização aceita pela autoridade no backend (`CollabEngineService`):** estado em RAM do pod dono (`active.doc` / `fileCollab.doc`, `baseVersion + updates.length`, escopado por `collabEpoch`). `PUSH_UPDATES` aceito e respondido via `PULL_UPDATES_RESPONSE` significa aceitação em RAM — **não** gravação no banco.
3. **Atualização efetivamente persistida no PostgreSQL (`DocumentCheckpointService` + `PrismaDocumentsRepository.saveCheckpoint`):** estado durável (`Project.currentVersion` / `active.persistedVersion`, `ProjectFile.content`, `DocumentSnapshot`) confirmado somente após `COMMIT` com validação de `ownerGeneration` e `expectedOldVersion`.

## Protocolo real do SCIA (auditado no código)

### Transporte e autenticação
- Endpoint WS: `/ws/documents/:documentId` (`documents.websocket.ts`).
- Autenticação no handshake: ticket efêmero de 60s (`POST /documents/:documentId/ws-ticket` -> `?ticket=...`), header `Authorization: Bearer` ou cookie `accessToken`.
- Validação de payload: `WsClientMessageSchema` (`z.discriminatedUnion` em `documents.schema.ts`), validando `ChangeSetJsonSchema`.

### Fluxo por mensagem
1. **`SYNC_INIT` (Servidor -> Cliente):** envia `document` (com `version = persistedVersion`, `collabEpoch`, `ownerGeneration`), `version` (versão OT de `mainEntryPath`), `collabEpoch`, `fileVersions` (mapa OT de todos os arquivos ativos), `comments` e `collaborators`.
2. **`PUSH_UPDATES` (Cliente -> Servidor):** enviado exclusivamente por `CollabPushPlugin` (`collabExtension.ts`) com `file`, `version = getSyncedVersion(state)`, `epoch`, `updates` (usando `getClientID(state)`). O plugin mantém `pushing = true` até `ackCollabPushEffect` (disparado após `receiveUpdates` ou reconexão) ou timeout de `5000ms`.
3. **Autoridade (`CollabEngineService.pushUpdates`):** sob `withDocumentLock(documentId)`, valida `expectedEpoch === active.collabEpoch` e `baseVersion <= clientVersion <= currentVersion`; se `clientVersion < currentVersion`, aplica `rebaseUpdates`; atualiza `Text`, remapeia comentários em memória (`ReviewCommentsService.remapCommentsOnUpdate`), compacta histórico além de `MAX_RETAINED_UPDATES = 500` ajustando `baseVersion`, incrementa `pendingOps` e agenda `DocumentCheckpointService.scheduleCheckpoint` (ou faz flush imediato se `pendingOps >= 50`).
4. **`PULL_UPDATES_RESPONSE` (Servidor -> Remetente e Sala):**
   - Ao remetente: envia `getUpdatesSince(documentId, targetFile, clientVersion)` com `fromVersion = clientVersion`, garantindo dreno de `unconfirmed` mesmo após deduplicação.
   - Aos demais clientes: broadcast com `fromVersion = result.fromVersion`, `version = result.newVersion`, `epoch`, `updates = result.rebasedUpdates`.
   - No cliente (`CodeMirrorEditor.tsx:applyCollabUpdatesBatch`): se `batch.fromVersion > getSyncedVersion(state)`, dispara `PULL_UPDATES` desde `syncedVer` (gap recovery); se `fromVersion <= syncedVer`, fatia `slice(syncedVer - fromVersion)` e aplica `receiveUpdates` + `ackCollabPushEffect`.
5. **`RESYNC_REQUIRED` / `RECONCILE_SYNC` / `SNAPSHOT_RESTORED`:** retornam conteúdo canônico, versão e `collabEpoch` quando há `EPOCH_MISMATCH`, `VERSION_OUT_OF_SYNC` (fora da janela `[baseVersion..currentVersion]`) ou rollback.
6. **`SNAPSHOT_SAVED` / `PERSISTENCE_ACK`:** emitidos após `saveCheckpoint` no PostgreSQL (atualmente `PERSISTENCE_ACK` é no-op em `useCollabWebSocket.ts`).

## Shared effects

`sharedEffects` não é usado atualmente no SCIA. Cursores remotos (`CURSOR_MOVE` / `CURSOR_UPDATE`) e comentários (`ADD_COMMENT` / `COMMENT_ADDED` etc.) trafegam em mensagens WS separadas e são mantidos por `StateField`s com remapeamento local `tr.changes.mapPos(...)` no cliente (e no servidor para comentários).

## Lacunas críticas atuais e cenários obrigatórios de teste

### Lacunas identificadas na auditoria
- **Multi-pod (`k8s/manifests/backend-cluster.yaml` + `redis.service.ts` + `documents.websocket.ts`):** `sessionAffinity: ClientIP` + `4009` sem tratamento de parada em `useCollabWebSocket` gera loop de reconexão quando coautores em IPs distintos caem em pods diferentes; além disso, `renewDocumentLease` tem retorno ignorado e `acquireDocumentLease` falha em aberto se `REDIS_FAIL_CLOSED !== 'true'` ou em exceção.
- **`resyncFileState` (`CodeMirrorEditor.tsx` + `CollabEditorContext.tsx`):** quando `clearAll = true` (reconexão com novo `collabEpoch` ou `SNAPSHOT_RESTORED`), descarta `unconfirmed` pendentes e, se a aba ativa for secundária, aplica o conteúdo de `main.tex` sobre a aba secundária ativa.
- **`evictInactiveDocs` (`collab-engine.service.ts`):** roda fora de `withDocumentLock` e usa `lastActiveAt` atualizado apenas em `pushUpdates`.

### Cenários que sempre devem ser testados
- Dois usuários (e duas abas do mesmo usuário) editam a mesma posição simultaneamente.
- Cliente envia update com versão antiga dentro e fora de `MAX_RETAINED_UPDATES = 500`.
- Cliente repete `PUSH_UPDATES` após timeout (`PUSH_ACK_TIMEOUT_MS`) / perda de ACK (deduplicação devolvendo sequência contígua).
- Broadcast chega com gap (`fromVersion > getSyncedVersion`) disparando `PULL_UPDATES`.
- Reconexão com mesmo `collabEpoch` vs. `collabEpoch` novo (incluindo com aba secundária ativa e com `unconfirmed` pendentes).
- Pod reinicia ou perde lease Redis após aceitar updates em RAM e antes do checkpoint PostgreSQL.
- Checkpoint concorrente com `ownerGeneration` / `expectedOldVersion` divergentes e erro transitório de I/O.
- Troca de arquivo durante `fetchFileContent` ou lint LanguageTool pendente.
