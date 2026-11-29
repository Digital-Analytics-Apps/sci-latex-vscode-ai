# Code Review Técnico: Feature `/editor` & Análise do `@codemirror/collab`

**Data:** 2026-11-28  
**Escopo:** Análise da biblioteca `@codemirror/collab` (referência [`codemirror.net/examples/collab/`](https://codemirror.net/examples/collab/) + código instalado) e Code Review passivo completo da feature `/editor` (Frontend + Backend).  
**Diretrizes verificadas:** `.agents/rules/architecture-standards.md`, `.agents/rules/fastify-zod-routes.md`, princípios SOLID e tipagem TypeScript.

---

## Sumário

1. [Como funciona a lib `@codemirror/collab`](#1-como-funciona-a-lib-codemirrorcollab)
2. [Resumo dos Achados](#2-resumo-dos-achados)
3. [Achados Críticos — Bugs de Concorrência, Dessincronização e Segurança](#-3-achados-críticos--bugs-de-concorrência-dessincronização-e-segurança)
4. [Achados Médios — Fragilidades, Performance e UX](#-4-achados-médios--fragilidades-performance-e-ux)
5. [SOLID, Arquitetura e Regras do Projeto](#5-solid-arquitetura-e-regras-do-projeto)
6. [Tipagem TypeScript Correta](#6-tipagem-typescript-correta)
7. [Forma Correta de Implementar o Fluxo com `@codemirror/collab`](#7-forma-correta-de-implementar-o-fluxo-com-codemirrorcollab)
8. [Plano de Ação Priorizado](#8-plano-de-ação-priorizado)

---

## 1. Como funciona a lib `@codemirror/collab`

Com base na implementação instalada em `frontend/node_modules/@codemirror/collab/dist/index.js` e `index.d.ts` e no padrão oficial da documentação (`codemirror.net/examples/collab/`), a biblioteca implementa **Operational Transformation (OT) centralizada** no modelo **Authority (Servidor) + Peers (Clientes)**.

### 1.1 Estado Interno no Cliente (`collabField` e `collabConfig`)

Ao registrar a extensão `collab({ startVersion, clientID, sharedEffects })`:

* **`collabConfig`** (`Facet`): combina a configuração e gera automaticamente um `generatedID` aleatório por instância de extensão (`Math.floor(Math.random() * 1e9).toString(36)`), caso `clientID` não seja informado.
* **`collabField`** (`StateField`): mantém `{ version: number, unconfirmed: LocalUpdate[] }`.
  * Toda transação local que altera o documento (`!tr.changes.empty`) ou retorna `sharedEffects(tr)` empilha um `LocalUpdate(tr, tr.changes, effects, clientID)` em `unconfirmed` **sem avançar `version`**.
  * **Detalhe crítico da implementação (`index.js:37-46`):**
    ```js
    update(collab, tr) {
        let isSync = tr.annotation(collabReceive);
        if (isSync)
            return isSync;
        let { sharedEffects, clientID } = tr.startState.facet(collabConfig);
        let effects = sharedEffects(tr);
        if (effects.length || !tr.changes.empty)
            return new CollabState(
                collab.version,
                collab.unconfirmed.concat(new LocalUpdate(tr, tr.changes, effects, clientID))
            );
        return collab;
    }
    ```
    O `collabField` **NÃO ignora `Transaction.remote.of(true)`**. Ele só ignora transações marcadas com a annotation interna `collabReceive` (produzida exclusivamente por `receiveUpdates()`). Qualquer outro `view.dispatch({ changes, annotations: [Transaction.remote.of(true)] })` é tratado pelo `@codemirror/collab` como **edição local a ser enviada ao servidor**.

### 1.2 As Funções Públicas e Suas Invariantes

| Função | Papel | Invariante Obrigatória |
| :--- | :--- | :--- |
| `sendableUpdates(state)` | Retorna `unconfirmed` (alterações locais ainda não confirmadas pela autoridade). | Não deve ser reenviado enquanto já houver um push em voo aguardando ACK. |
| `getSyncedVersion(state)` | Retorna `collabField.version` (última versão confirmada pela autoridade). | Avança exclusivamente quando `receiveUpdates(state, updates)` é aplicado. |
| `getClientID(state)` | Retorna o `clientID` ativo no `collabConfig` daquele `EditorState`. | Deve identificar **uma única instância de editor/aba**, nunca ser compartilhado entre abas ou usuários. |
| `receiveUpdates(state, updates)` | Gera uma `Transaction` que avança `version += updates.length`, drena confirmações próprias e aplica mudanças remotas remapeando `unconfirmed`. | `updates` deve ser **exatamente contíguo** a partir de `getSyncedVersion(state)`, sem saltos nem omissões dos próprios updates confirmados. |
| `rebaseUpdates(updates, over)` | Usada na autoridade quando `clientVersion < serverVersion`. Deduplica updates já aceitos do mesmo `clientID` e transpõe os restantes sobre `over`. | Depende de `clientID` único por instância e da lista completa de `over = serverUpdates.slice(clientVersion)`. |

### 1.3 Como `receiveUpdates` confirma updates próprios (`index.js:64-81`)

`receiveUpdates` **não compara conteúdo**, nem aplica suas próprias mudanças e depois desfaz; ele faz **pareamento posicional**:

```js
let own = 0;
for (let update of updates) {
    let ours = own < unconfirmed.length ? unconfirmed[own] : null;
    if (ours && ours.clientID == update.clientID) {
        if (changes)
            changes = changes.map(ours.changes, true);
        effects = StateEffect.mapEffects(effects, update.changes);
        own++;
    } else {
        effects = StateEffect.mapEffects(effects, update.changes);
        if (update.effects)
            effects = effects.concat(update.effects);
        changes = changes ? changes.compose(update.changes) : update.changes;
    }
}
if (own)
    unconfirmed = unconfirmed.slice(own);
```

**Consequências diretas:**
1. Se dois editores/abas tiverem o **mesmo `clientID`**, `ours.clientID == update.clientID` será `true` para edições da **outra aba**, fazendo o editor local **ignorar a edição remota** sem aplicá-la ao texto.
2. Se o servidor confirmar apenas com `updates: []` (sem devolver os updates do próprio autor ou os intermediários desde `clientVersion`), `own` permanece `0`, `unconfirmed` **nunca é limpo** e `version` **nunca avança**.

### 1.4 O Padrão Oficial (`codemirror.net/examples/collab/`)

No padrão oficial:
* O **Push** tem uma flag assíncrona `pushing`: enquanto um `pushUpdates` está em trânsito, novas edições acumulam em `unconfirmed` sem disparar novos envios. Somente após a confirmação (e aplicação de `receiveUpdates`), `pushing` volta a `false` e verifica se restou algo em `sendableUpdates`.
* O **Pull** garante continuidade a partir de `getSyncedVersion(state)`. Se houver lacuna de versão, o cliente puxa desde sua versão sincronizada antes de aplicar novos broadcasts.

---

## 2. Resumo dos Achados

- 🔴 **Críticos (Bugs Severos / Concorrência / Segurança):** **9**
- 🟡 **Avisos (Fragilidades / Performance / Memory Leaks / UX):** **4**
- 🔵 **Arquitetura / SOLID / Regras do Projeto / Tipagem:** **5**

---

## 🔴 3. Achados Críticos — Bugs de Concorrência, Dessincronização e Segurança

### C1. `clientID` igual a `userId` (ou `'anon'`) quebra edição multi-aba e usuários anônimos
* **Arquivos:**
  * `frontend/src/features/editor/components/CodeMirrorEditor.tsx` (linhas 218, 426–435)
  * `frontend/src/features/editor/extensions/collab/collabExtension.ts` (linha 39)
* **Código atual:**
  ```ts
  // CodeMirrorEditor.tsx:426-435
  collab({
    startVersion: collabVersion || 0,
    clientID: currentUserId || 'anon',
  }),
  ```
  ```ts
  // CodeMirrorEditor.tsx:218 e collabExtension.ts:39
  clientID: currentUserIdRef.current || 'anon',
  ```
* **Problema:** O mesmo usuário em duas abas (ou dois usuários com `'anon'`) compartilham o mesmo `clientID`. Além disso, a serialização nem lê `getClientID(view.state)`.
* **Impacto:** Em `receiveUpdates` e `rebaseUpdates`, edições da segunda aba são interpretadas como ecos da primeira e descartadas silenciosamente, corrompendo a convergência do documento.
* **Correção:** Omitir `clientID` no `collab({ startVersion })` (para usar o ID aleatório por instância gerado pela lib) ou usar `${userId}:${crypto.randomUUID()}`, e sempre ler com `getClientID(view.state)`.

---

### C2. Push duplicado em dobro + `pushing` resetado sincronamente sem aguardar ACK
* **Arquivos:**
  * `frontend/src/features/editor/extensions/collab/collabExtension.ts` (linhas 23–45)
  * `frontend/src/features/editor/components/CodeMirrorEditor.tsx` (linhas 209–224, 471–476)
* **Problema:**
  1. Na **mesma** atualização do editor (`update.docChanged`), **dois** pontos disparam `PUSH_UPDATES`: `collabPushPlugin.update()` (`collabExtension.ts:27`) e `EditorView.updateListener` via `tryPush()` (`CodeMirrorEditor.tsx:475`).
  2. Ambos fazem `this.pushing = true; ... onPush(...); this.pushing = false;` **sincronamente**, sem esperar o `PULL_UPDATES_RESPONSE` do servidor.
* **Impacto:** Cada tecla envia **duas** mensagens `PUSH_UPDATES` idênticas. Sob digitação rápida, enquanto a 1ª resposta não volta, cada tecla subsequente reenvia todo o array `unconfirmed` crescente para a mesma `clientVersion`, gerando tempestade de pacotes, rebases redundantes e risco de `CollabApplyConflict`.
* **Correção:** Manter apenas **um** `ViewPlugin` responsável pelo push, mantendo `this.pushing = true` até o recebimento da confirmação (ou erro/timeout com retry), drenando novos `sendableUpdates` ao fim do `receiveUpdates`.

---

### C3. Motor dual (`@codemirror/collab` + `APPLY_DELTA` + `reconcileContent`) polui `unconfirmed` e sobrescreve digitação
* **Arquivos:**
  * `frontend/src/features/editor/components/CodeMirrorEditor.tsx` (linhas 723–798)
  * `frontend/src/features/editor/context/CollabEditorContext.tsx` (linhas 418–442, 715–738)
  * `frontend/src/features/editor/components/EditorWorkspace.tsx` (linhas 340–358)
* **Problema:**
  1. `handleSnapshotSaved` (`CollabEditorContext.tsx:426`) chama `reconcileListenerRef.current?.(rootPath, snapshot.content)` a cada checkpoint automático (~3s). Se o usuário digitou nos milissegundos entre o envio do snapshot e o retorno do evento, `reconcileContent` **reverte** o texto digitado localmente para o conteúdo do snapshot.
  2. `reconcileContent` e `applyRemoteDelta` aplicam `Transaction.remote.of(true)` sem `collabReceive`. Conforme mostrado na Seção 1.1, `@codemirror/collab` **não ignora `Transaction.remote`**, portanto injeta essas alterações em `unconfirmed` como edições locais e as reenvia de volta ao servidor.
  3. `handleInsertSnippet` (`CollabEditorContext.tsx:730`) e `EditorDiffViewer.onRestoreVersion` (`EditorWorkspace.tsx:341-356`) ainda enviam `APPLY_DELTA`. No backend (`documents.websocket.ts:366-388`), `APPLY_DELTA` responde `ACK_DELTA` (ignorado em `useCollabWebSocket.ts`) e só envia `DELTA_BROADCAST` para os demais — o remetente de `handleInsertSnippet` nem atualiza o próprio `EditorView`, e `onRestoreVersion` chama `handleDocContentChange(snap.content)` que também não atualiza o `EditorView`.
* **Correção:** Remover completamente `APPLY_DELTA`, `applyRemoteDelta` e `reconcileContent` sobre sessões ativas. Inserções de snippet devem despachar uma transação normal no `EditorView`; restauração de snapshot deve usar `RESTORE_SNAPSHOT` com reinicialização limpa do `EditorState` colaborativo.

---

### C4. Quebra de continuidade no `PULL_UPDATES_RESPONSE` e perda de mensagens por React State Batching
* **Arquivos:**
  * `backend/src/modules/documents/documents.websocket.ts` (linhas 241–285)
  * `frontend/src/features/editor/context/CollabEditorContext.tsx` (linhas 385–403)
  * `frontend/src/features/editor/components/CodeMirrorEditor.tsx` (linhas 702–720)
* **Fluxo atual vs. falha:**
  ```mermaid
  sequenceDiagram
      participant C1 as Cliente A (ver=5)
      participant WS as Backend WS
      participant C2 as Cliente B (ver=3, atrasado)
      C1->>WS: PUSH_UPDATES (ver=5, [opA])
      WS-->>C1: PULL_UPDATES_RESPONSE (ver=6, [opA])
      WS-->>C2: PULL_UPDATES_RESPONSE (ver=6, [opA])
      Note over C2: C2 está na ver=3, recebe opA (base ver=5)
      Note over C2: receiveUpdates() falha -> catch { // Ignora erro }
      Note over C2: C2 nunca chama PULL_UPDATES -> dessincronizado!
  ```
* **Problemas específicos:**
  1. **Gap não tratado:** Broadcast envia apenas `result.rebasedUpdates` sem `fromVersion`. Se um peer estiver atrasado, `receiveUpdates` falha no `ChangeSet`, `CodeMirrorEditor.tsx:715` engole a exceção em silêncio e o frontend nunca envia `PULL_UPDATES`.
  2. **Deduplicação trava o remetente (`documents.websocket.ts:274-285`):** Quando `result.rebasedUpdates.length === 0`, o backend envia `updates: []`. Se o remetente ainda tinha updates não confirmados em `unconfirmed` que foram deduplicados pelo servidor, `updates: []` nunca os drena em `receiveUpdates`. O correto é enviar `service.getUpdatesSince(documentId, targetFile, clientVersion)` mesmo quando `rebasedUpdates.length === 0`.
  3. **React state batching (`CollabEditorContext.tsx:387-392`):** `setIncomingCollabUpdates({ ..., timestamp: Date.now() })` sobrescreve updates se dois `PULL_UPDATES_RESPONSE` chegarem no mesmo milissegundo ou no mesmo ciclo de render do React 18, perdendo updates do stream e quebrando `receiveUpdates`.

---

### C5. Mistura entre versão do PostgreSQL e versão OT + perda de histórico em restart/eviction
* **Arquivos:**
  * `backend/src/modules/documents/documents.service.ts` (linhas 72–111, 170–188, 371–387, 1100–1112)
  * `backend/src/modules/documents/documents.websocket.ts` (linhas 595–611)
* **Problema:**
  1. Na 1ª carga (`getDocument`), o serviço cria `activeDocs` com `updates: []` (`collabVersion = 0`), mas retorna `doc` com `version: doc.version` (versão de snapshot do Postgres, ex: `15`). Na 2ª chamada (`linha 77`), sobrescreve `version: active.updates.length` (`0`).
  2. Em restart de pod, `evictInactiveDocs()` (`linha 1100`) ou conflito de fencing (`linha 614`), `active.updates` volta a `[]` (`length === 0`). Clientes ainda abertos/reconectando enviam `PUSH_UPDATES` com `clientVersion = 42`. No backend (`linha 371`):
     ```ts
     if (clientVersion < targetUpdates.length) // 42 < 0 é FALSE!
     ```
     O rebase é pulado e o `ChangeSet` defasado é aplicado sobre o documento atual, causando `CollabApplyConflict` ou corrupção.
* **Correção:** Separar explicitamente `snapshotVersion` (Postgres) de `collabVersion` (OT) e introduzir um `collabEpoch` (UUID gerado ao carregar o documento em memória). Se `clientVersion > targetUpdates.length` ou o `collabEpoch` divergir, rejeitar o push com `EPOCH_MISMATCH` / `VERSION_OUT_OF_SYNC` para o cliente fazer resync completo.

---

### C6. Race conditions em `pushUpdates` e `flushCheckpoint` no Backend
* **Arquivos:**
  * `backend/src/modules/documents/documents.service.ts` (linhas 342–356, 439–463, 533–641)
* **Problema:**
  1. `pushUpdates` é `async` e faz `await this.listProjectFiles(documentId)` (`linha 344`) sem lock por documento/arquivo. Duas mensagens simultâneas para um arquivo secundário recém-aberto entram ambas em `if (!fileCollab)` e a segunda sobrescreve `active.filesCollab.set(file, fileCollab)`, perdendo o update da primeira.
  2. `flushCheckpoint` incrementa `active.version++` (`linha 543`) **antes** dos `await` (`listProjectFiles` e `saveCheckpoint`). Se `saveCheckpoint` falhar por erro transitório de I/O/DB (não contendo `'Conflict'`), `active.version` fica adiantado e causará `Conflict` permanente depois.
  3. Enquanto `await saveCheckpoint()` executa, novos `pushUpdates` incrementam `active.pendingOps`; ao final (`linha 621`), `active.pendingOps = 0` zera inclusive operações que chegaram durante a escrita no banco.
* **Correção:** Serializar operações por `documentId` com uma fila/mutex em memória, capturar `opsFlushed = active.pendingOps` antes do `await`, e só incrementar/commitar `active.version` e subtrair `active.pendingOps -= opsFlushed` após `saveCheckpoint` ter sucesso.

---

### C7. Troca de abas desmonta o `EditorView` e dessincroniza arquivos secundários
* **Arquivos:**
  * `frontend/src/features/editor/components/EditorWorkspace.tsx` (linha 256)
  * `frontend/src/features/editor/components/CodeMirrorEditor.tsx` (linhas 481–491)
  * `frontend/src/features/editor/context/CollabEditorContext.tsx` (linhas 397–400, 581–601)
  * `backend/src/modules/documents/documents.service.ts` (linhas 790–792)
* **Problema:**
  1. `key={`${activeFile}-${userId}`}` destrói o `EditorView` a cada troca de aba. O `editorStateCache` não serializa `collabField`, descartando `unconfirmed` pendentes.
  2. Quando chega `PULL_UPDATES_RESPONSE` para uma aba secundária fechada/em background (`CollabEditorContext.tsx:397-400`), ele limpa `editorStateCache` e `fileContentsRef.current[targetFile]`, **mas não atualiza o state React `fileContents[targetFile]`**. Ao reabrir a aba, o editor inicia com conteúdo antigo e `collabVersion` avançada.
  3. Como `CodeMirrorEditor` só chama `tryPush()` (e nunca `onApplyLocalDelta`), `handleSecondaryDelta` nunca roda na digitação normal. E se o endpoint REST `PUT /files/:fileId/content` (`documents.service.ts:790`) for chamado, ele altera o Postgres sem invalidar `active.filesCollab` em memória, sendo sobrescrito no próximo `flushCheckpoint`.

---

### C8. Segurança: Autenticação Fail-Open, RBAC ausente e IDOR
* **Arquivos:**
  * `backend/src/modules/documents/documents.websocket.ts` (linhas 103–145, 195–550)
  * `backend/src/modules/documents/documents.routes.ts` (linhas 16–238)
  * `backend/src/modules/documents/documents.controller.ts` (linhas 136–219)
  * `frontend/src/features/editor/hooks/useCollabWebSocket.ts` (linha 109)
* **Problema:**
  1. **WS sem barreira de autenticação/RBAC:** Token inválido/ausente no handshake não fecha o socket — o usuário entra como anônimo (`isAuthenticated: false`), recebe `SYNC_INIT` com todo o conteúdo e pode enviar `PUSH_UPDATES`, `APPLY_DELTA`, `ADD_COMMENT`, `REPLY_COMMENT`, `RESOLVE_COMMENT` e `DELETE_COMMENT`. Mesmo um usuário autenticado com `role === 'VIEWER'` só é bloqueado em `RESTORE_SNAPSHOT` (`linha 513`).
  2. **Token na query string:** `wsUrl = ...&token=${encodeURIComponent(token)}` vaza JWT em logs HTTP/proxy/browser history.
  3. **Rotas REST sem auth/RBAC e com IDOR:** Nenhuma rota em `documentsRoutes` aplica `authMiddleware` ou verifica vínculo do usuário com o projeto (`documentId`). Além disso, `getFileRaw`, `deleteFile`, `getFileContent` e `updateFileContent` ignoram `documentId` ao buscar/atualizar por `fileId` no banco, permitindo manipular arquivos de outros projetos.

---

### C9. Split-brain em Multi-Pod sem Sticky Session / PubSub e Lease Fail-Open
* **Arquivos:**
  * `backend/src/modules/documents/documents.websocket.ts` (linhas 155–171)
  * `backend/src/infra/redis/redis.service.ts` (linhas 62–64, 88–90)
* **Problema:** Quando `lease.acquired === false` (documento pertence ao Pod A), o Pod B apenas loga `console.warn` e atende o cliente localmente com um `activeDocs` separado, causando split-brain imediato (sem redirecionamento nem Redis Pub/Sub entre pods). Se o Redis falhar, `acquireDocumentLease` retorna `{ acquired: true }` (fail-open).

---

## 🟡 4. Achados Médios — Fragilidades, Performance e UX

### M1. Fila de mensagens offline cega e `safeSend` instável
* **Arquivo:** `frontend/src/features/editor/hooks/useCollabWebSocket.ts` (linhas 120–125, 266–274, 314–324)
* **Problema:** `messageQueueRef` acumula `CURSOR_MOVE` antigos e `PUSH_UPDATES` de sessões antigas e descarrega tudo no `ws.onopen` antes mesmo do `SYNC_INIT`. `safeSend` depende de `[isOnline]`, recriando `sendCursorMove` e disparando `sendCursorMove(0, activeFile)` ao alternar rede. `reconnectTimer` usa intervalo fixo de `2000ms` sem backoff exponencial/jitter, e `activeEditorTimeoutRef` não é limpo no unmount.

### M2. Comentários e Cursores sem remapeamento local (`mapPos`) e código duplicado
* **Arquivos:**
  * `frontend/src/features/editor/extensions/comments/commentsExtension.ts` (linhas 114–191)
  * `frontend/src/features/editor/extensions/cursors/remoteCursorsExtension.ts` (linhas 178–183)
  * `backend/src/modules/documents/documents.service.ts` (linhas 416–423)
* **Problema:**
  * No frontend, `commentsField` e `remoteCursorsField` reconstroem decorações no `tr.docChanged` usando posições antigas sobre `tr.newDoc`, sem mapear via `tr.changes.mapPos(...)`.
  * No backend, `pushUpdates` só ajusta `comment.from`/`to` quando `isMain` é `true` (ignora comentários em arquivos secundários) e nunca envia as posições recalculadas ao frontend.
  * `selectionCommentTooltipField` (`commentsExtension.ts:135`) é código morto duplicado pela lógica manual de `mousedown`/`mouseup` + `EditorCommentDialog` em `CodeMirrorEditor.tsx`.

### M3. Custo O(N) por keystroke, `value` não memoizado e layout listener incompleto
* **Arquivos:**
  * `frontend/src/features/editor/components/CodeMirrorEditor.tsx` (linhas 293–345, 473)
  * `frontend/src/features/editor/context/CollabEditorContext.tsx` (linhas 798–865)
* **Problema:**
  * `update.state.doc.toString()` é chamado a cada tecla no `updateListener`.
  * O objeto `value` passado ao `CollabEditorContext.Provider` não é envolvido em `useMemo`, re-renderizando todos os consumidores a cada atualização de cursor remoto ou `historyStatus`.
  * `updateLinePositions` envia `scrollTop` para alinhar comentários na sidebar, mas não escuta eventos de `scroll` no `view.scrollDOM`.

### M4. Crescimento ilimitado de snapshots/histórico e vazamento de memória
* **Arquivos:**
  * `backend/src/modules/documents/documents.service.ts` (linhas 561–579, 1100–1112)
  * `backend/src/modules/documents/documents.websocket.ts` (linhas 34–39)
* **Problema:**
  * Cada `flushCheckpoint` (3s de inatividade) embute o conteúdo completo de todos os arquivos de texto dentro do JSONB `manifest` de `DocumentSnapshot`, gerando crescimento acelerado no PostgreSQL.
  * `active.updates` cresce sem limite durante sessões longas (sem janela/compactação com fallback de resync).
  * `evictInactiveDocs` remove de `activeDocs`, mas nunca limpa `commentsMap` (memory leak).
  * O `setInterval` global de `documents.websocket.ts:34` não é registrado/limpo no hook `onClose` do Fastify.

---

## 5. SOLID, Arquitetura e Regras do Projeto

### 5.1 Violações de SOLID

1. **SRP (Single Responsibility Principle):**
   * **`DocumentsService`** (`backend/src/modules/documents/documents.service.ts` — 1.134 linhas): concentra 6 responsabilidades distintas (motor OT `@codemirror/collab`, debounce/checkpoints, CRUD + importação ZIP, storage MinIO, orquestração de compilação + telemetria, e gestão de comentários). Deve ser dividido em serviços especializados (`CollabSessionService`, `CheckpointService`, `ProjectFilesService`, `LatexCompilerService`, `CommentsService`).
   * **`CodeMirrorEditor.tsx`** (893 linhas) e **`CollabEditorContext.tsx`** (866 linhas): misturam montagem de extensões CodeMirror, engine collab, engine legado, diff/reconciliação, cálculo de layout de comentários, WebSocket e estado de abas/UI.
2. **DIP (Dependency Inversion Principle):**
   * `documents.websocket.ts` importa diretamente os singletons concretos `defaultDocumentsService` e `redisService` em vez de receber dependências via injeção/opções de plugin.
   * `DocumentsService` importa diretamente funções concretas de `infra/minio.ts` e `telemetryBus`, dificultando testes isolados sem mocks de módulo (`vi.mock`).
3. **OCP / ISP:**
   * A mistura de protocolos (`PUSH_UPDATES`, `APPLY_DELTA`, `REQUEST_RECONCILE`) acopla `EditorWorkspace`, `CollabEditorContext`, `CodeMirrorEditor` e `DocumentsService` a múltiplos contratos redundantes.

### 5.2 Conformidade com `.agents/rules/architecture-standards.md` e `fastify-zod-routes.md`

| Regra do Projeto | Situação Atual | Arquivo |
| :--- | :--- | :--- |
| Proibido type assertions manuais em `request.params`/`body`/`query` | `DocumentsController` declara manualmente `FastifyRequest<{ Params: ...; Body: ... }>` nos métodos em vez de inferir via `ZodTypeProvider`. | `documents.controller.ts` |
| Rotas devem definir `schema` completo (`tags`, `summary`, `security`, `params`/`body`/`response`) | Faltam `security` e `response` em diversas rotas (`compile`, `uploadFile`, `getFileRaw`, `getFileContent`) e falta `preHandler` de auth/RBAC. | `documents.routes.ts` |
| Controller fino apenas para HTTP parsing/status | `createFromZip`, `uploadFile` e `getFileContent` fazem validação de MIME/extensão e busca/filtro `.find()` dentro do controller. | `documents.controller.ts` |
| Plugin Fastify com `FastifyPluginAsyncZod` | `documentsWebSocketPlugin` usa `FastifyPluginAsync` + `.withTypeProvider<ZodTypeProvider>()` inline, e não valida mensagens WS com Zod. | `documents.websocket.ts` |
| DI por Parameter Properties | `DocumentsService` usa `constructor(private readonly ...)` corretamente para repositórios, mas acopla MinIO e `telemetryBus` por import estático. | `documents.service.ts` |

---

## 6. Tipagem TypeScript Correta

1. **Frontend sem `"strict": true`:**
   * `frontend/tsconfig.app.json` habilita apenas `noUnusedLocals`, `noUnusedParameters` e `noFallthroughCasesInSwitch`, mas **não habilita `"strict": true`** (`strictNullChecks`, `noImplicitAny`), deixando `any` implícitos e nulabilidades passarem sem erro de compilação.
2. **`JSON.parse` retornando `any` sem validação de schema:**
   * **Backend (`documents.websocket.ts:190`):** `const message = JSON.parse(raw.toString())` é `any`. Um payload malformado como `{ "type": "ADD_COMMENT" }` sem `comment` causa crash (`TypeError`) ao ler `message.comment.from`. Deve ser validado via `z.discriminatedUnion('type', [...])` (reaproveitando e corrigindo os schemas de `documents.schema.ts`, onde `PushUpdatesSchema` existe mas não é usado).
   * **Frontend (`useCollabWebSocket.ts:129`):** `const msg = JSON.parse(event.data)` é `any`. Deve ser tipado com uma discriminated union `ServerWsMessage` + type guard/validador.
3. **`changes: unknown` e divergência de contratos:**
   * `CollabUpdateSchema` (`documents.schema.ts:41-44`) e `CollabUpdateJSON` (`collab.types.ts:30-33`) usam `changes: unknown`. O JSON do `ChangeSet` possui estrutura bem definida (`Array<number | [number, ...string[]]>`), que deve ser validada com Zod antes de `ChangeSet.fromJSON(...)`.
   * `SnapshotRestoredPayload.files` (`collab.types.ts:80`) usa `{ path: string; content?: string }[]`, divergindo do `ProjectFile` real retornado por `service.listProjectFiles(documentId)`.
4. **Casts inseguros, `any` explícito e timers:**
   * `redis.service.ts:43`: `catch (err: any)` deve ser `catch (err: unknown)`.
   * `documents.websocket.ts:95-98`: `(connection: unknown, req)` com cast forçado `(connection as { socket: WebSocket }).socket` e `rawSocket as WebSocket` (usar tipagem oficial do `@fastify/websocket` / `WebSocket`).
   * `useCollabWebSocket.ts:66` e `CollabEditorContext.tsx:581`: tipagem de timers misturando `number | null` com `setTimeout(...)` global (preferir `ReturnType<typeof setTimeout>` ou `window.setTimeout` consistentemente).
   * `CodeMirrorEditor.tsx`: parâmetros mortos (`_version`, `_pendingCommentSelection`, `_view`) e `eslint-disable-next-line react-hooks/exhaustive-deps` ocultando dependências desatualizadas (`settings`, `content`, `activeFile`).

---

## 7. Forma Correta de Implementar o Fluxo com `@codemirror/collab`

```mermaid
sequenceDiagram
    participant UI as EditorView (ViewPlugin)
    participant State as Map<file, EditorState>
    participant WS as WebSocket Client
    participant Auth as Authority (Backend + Mutex por doc/file)

    Note over UI,Auth: 1. Handshake inicial
    WS->>Auth: Connect (JWT via header/cookie/protocol)
    Auth-->>WS: SYNC_INIT { collabEpoch, mainEntryPath, content, version, fileVersions }
    WS->>State: Cria EditorState com collab({ startVersion: version }) (clientID único automático)

    Note over UI,Auth: 2. Edição local com lock assíncrono (in-flight)
    UI->>UI: pushing = true; lê sendableUpdates(state), getSyncedVersion(state), getClientID(state)
    UI->>WS: PUSH_UPDATES { file, epoch, version, updates }
    WS->>Auth: Enfileira na fila/mutex do documento
    Auth->>Auth: Valida epoch + rebaseUpdates() se clientVersion < serverVersion
    Auth-->>WS: PUSH_ACK / PULL_UPDATES_RESPONSE { file, epoch, fromVersion: clientVersion, version: newVersion, updates: sinceClientVer }
    WS->>UI: dispatch(receiveUpdates(state, updates))
    UI->>UI: pushing = false; se sendableUpdates(state).length > 0, envia próximo lote

    Note over UI,Auth: 3. Broadcast para outros peers & recuperação de gap
    Auth-->>WS: Broadcast { file, epoch, fromVersion: prevVer, version: newVer, updates: rebasedUpdates }
    alt fromVersion === getSyncedVersion(state)
        WS->>State: dispatch(receiveUpdates(state, updates))
    else fromVersion > getSyncedVersion(state) (Gap)
        WS->>Auth: PULL_UPDATES { file, version: getSyncedVersion(state) }
    else epoch diferente ou clientVersion > serverVersion
        WS->>Auth: REQUEST_RESYNC { file } -> recria EditorState com startVersion do servidor
    end
```

### Regras essenciais da implementação correta:
1. **Um único canal de edição:** toda alteração no texto (digitação, snippets, formatação) ocorre via transações do CodeMirror e trafega apenas por `PUSH_UPDATES` / `PULL_UPDATES`.
2. **Estado por arquivo mantido em `Map<string, EditorState>`:** trocar de aba chama `view.setState(state)` em vez de desmontar o `EditorView` com `key={activeFile}`, preservando `collabField`, `unconfirmed`, histórico de undo/redo e permitindo aplicar `receiveUpdates` em arquivos abertos em background.
3. **Canal direto para updates remotos:** substituir `useState` com `timestamp: Date.now()` por uma fila/listener imperativo que entrega os updates diretamente ao `EditorState` do arquivo alvo sem risco de perda por batching do React.
4. **Reset limpo em `RESTORE_SNAPSHOT`:** em vez de simular delta gigante, o servidor incrementa `collabEpoch` (ou limpa `updates` com nova geração), envia `SNAPSHOT_RESTORED` com `{ content, version: 0, collabEpoch }`, e todos os clientes recriam o `EditorState` daquele arquivo com `startVersion: 0`.

---

## 8. Plano de Ação Priorizado

### Fase 1 — Estabilidade do Motor Colaborativo (Imediato)
1. Remover `tryPush()` duplicado em `CodeMirrorEditor.tsx` e tornar `pushing` assíncrono no `collabPushPlugin` (só libera após ACK/erro).
2. Deixar `collab()` gerar `clientID` único por instância e usar `getClientID(view.state)`.
3. No backend (`documents.websocket.ts`), sempre retornar `getUpdatesSince(documentId, targetFile, clientVersion)` ao remetente mesmo quando `rebasedUpdates.length === 0`, e incluir `fromVersion` nos broadcasts.
4. Remover a chamada `reconcileListenerRef.current?.(rootPath, snapshot.content)` de `handleSnapshotSaved` e remover `applyRemoteDelta` / `reconcileContent` sobre o texto vivo.

### Fase 2 — Consistência, Multi-Arquivo e Resiliência (Curto Prazo)
1. Adicionar mutex/fila por `documentId` em `DocumentsService` para serializar `pushUpdates`, `flushCheckpoint` e `restoreSnapshot`, corrigindo a mutação prematura de `active.version` e o reset de `pendingOps`.
2. Introduzir `collabEpoch` no `SYNC_INIT` / `PUSH_UPDATES` e implementar recuperação automática via `PULL_UPDATES` no frontend quando `fromVersion > getSyncedVersion(state)`.
3. Substituir `incomingCollabUpdates` via `useState` por callback direto e preservar `EditorState` por arquivo (`view.setState(...)`) sem `key={activeFile}`.
4. Eliminar `APPLY_DELTA` (ajustar `handleInsertSnippet` para despachar transação no `EditorView` e `EditorDiffViewer` para usar `RESTORE_SNAPSHOT`).

### Fase 3 — Segurança, Arquitetura e Tipagem (Médio Prazo)
1. Exigir JWT válido no handshake WebSocket (sem fallback anônimo e evitando token em query string se possível, ex: cookie `HttpOnly` ou subprotocol), aplicar RBAC em todas as mensagens WS e adicionar `authMiddleware` + validação de ownership (`documentId` + `fileId`) nas rotas REST.
2. Validar todas as mensagens WS com `z.discriminatedUnion` no backend e usar union discriminada tipada no frontend.
3. Ativar `"strict": true` em `frontend/tsconfig.app.json`.
4. Fatiar `DocumentsService` em serviços especializados conforme `.agents/rules/architecture-standards.md` e adequar `DocumentsController`/`DocumentsRoutes` ao `fastify-zod-routes.md`.
5. Resolver multi-pod com sticky sessions no Ingress/Load Balancer + verificação estrita de lease (ou Redis Pub/Sub para salas distribuídas), além de evitar duplicação completa do conteúdo de todos os arquivos no JSONB de todo checkpoint de 3s.
