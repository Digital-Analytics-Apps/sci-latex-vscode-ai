# Plano de Implementação: Refatoração e Correção da Feature `/editor` e `@codemirror/collab`

- **Data:** 2026-11-29 (Revisado com Modelo de Histórico em 4 Camadas — Padrão Overleaf)
- **Status:** Fases 1–8 Concluídas (Código, Testes, Benchmarks, ADR-007 e Spec Alinhados)
- **Referência Técnica:** [CODE_REVIEW_EDITOR_CODEMIRROR_COLLAB.md](../architecture/analysis/CODE_REVIEW_EDITOR_CODEMIRROR_COLLAB.md)
- **Especificação & ADR Alinhadas:** [adr-007-collaborative-editor-architecture-scaling.md](../architecture/adrs/adr-007-collaborative-editor-architecture-scaling.md), [collaborative-editor-spec.md](../specs/collaborative-editor-spec.md)
- **Diretrizes do Projeto:** `.agents/rules/architecture-standards.md`, `.agents/rules/fastify-zod-routes.md`

---

## 1. Visão Geral da Execução

Este plano endereça **todos** os problemas identificados no Code Review (Críticos `C1`–`C9`, Médios `M1`–`M4`, violações de `SOLID`/regras e tipagem TypeScript) **e** as lacunas pós-auditoria (`A1`–`A9`) identificadas ao confrontar a implementação real com as invariantes do `@codemirror/collab` e a distinção obrigatória dos **3 estados** (`getSyncedVersion` no cliente, autoridade em RAM no pod dono e persistência durável no PostgreSQL).

```
[Fase 1] Contratos, Schemas Zod e Tipagem Estrita (Frontend + Backend)        [CONCLUÍDA]
    │
    ▼
[Fase 2] Motor OT Colaborativo no Backend (Mutex, Epoch, Rebase & Checkpoint)  [CONCLUÍDA*]
    │
    ▼
[Fase 3] Motor OT Colaborativo no Frontend (ViewPlugin, clientID, Map<State>)  [CONCLUÍDA*]
    │
    ▼
[Fase 4] Remoção do Legado Dual-Engine, Comentários, Cursores e Performance    [CONCLUÍDA*]
    │
    ▼
[Fase 5] Segurança (WS Auth, RBAC, IDOR) & Escala Multi-Pod                    [PARCIAL*]
    │
    ▼
[Fase 6] Refatoração SOLID (3-Tier, DI, Decomposição) & Validação Inicial      [CONCLUÍDA]
    │
    ▼
[Fase 7] Correções Pós-Auditoria (@codemirror/collab, 3-Estados & Multi-Pod)   [CONCLUÍDA]
    │
    ▼
[Fase 8] Desacoplamento Autosave (3s) vs. Histórico de Versões (Sessão/Labels) [CONCLUÍDA]
```

> `*` Itens com lacunas remanescentes endereçadas na **Fase 7** (`A1`–`A9`).

---

## Fase 1 — Contratos, Schemas Zod e Tipagem Estrita

**Problemas resolvidos:** Tipagem `any` em `JSON.parse`, `changes: unknown`, divergência de `ProjectFile` vs `SnapshotRestoredPayload`, `frontend/tsconfig.app.json` sem `strict: true`, casts inseguros e ausência de validação Zod em mensagens WebSocket.

### Passo 1.1 — Definir Schemas Zod discriminados do protocolo WebSocket no Backend
* **Arquivo:** `backend/src/modules/documents/documents.schema.ts`
* **Tarefas:**
  - [ ] Substituir `changes: z.unknown()` em `CollabUpdateSchema` por schema estrito do JSON de `ChangeSet` (`z.array(z.union([z.number().int().nonnegative(), z.tuple([z.number().int().nonnegative()]).rest(z.string())]))` ou validador compatível com `ChangeSet.toJSON()`).
  - [ ] Adicionar `epoch: z.string().min(1).optional()` (e tornar obrigatório após Fase 2) em `PushUpdatesSchema` e `PullUpdatesSchema`.
  - [ ] Criar `WsClientMessageSchema = z.discriminatedUnion('type', [...])` cobrindo todas as mensagens válidas do cliente:
    - `PUSH_UPDATES` (`file`, `version`, `epoch`, `updates`)
    - `PULL_UPDATES` (`file`, `version`, `epoch`)
    - `REQUEST_RECONCILE` / `REQUEST_RESYNC` (`file`)
    - `CURSOR_MOVE` (`file`, `position`, `selectionStart?`, `selectionEnd?`)
    - `ADD_COMMENT`, `REPLY_COMMENT`, `RESOLVE_COMMENT`, `DELETE_COMMENT`
    - `RESTORE_SNAPSHOT` (`snapshotId`)
    - *(Manter `APPLY_DELTA` marcado como deprecated apenas até a conclusão da Fase 4, se necessário para transição).*
  - [ ] Exportar `type WsClientMessage = z.infer<typeof WsClientMessageSchema>`.

### Passo 1.2 — Validar payloads recebidos no WebSocket e remover casts inseguros
* **Arquivos:**
  * `backend/src/modules/documents/documents.websocket.ts`
  * `backend/src/infra/redis/redis.service.ts`
* **Tarefas:**
  - [ ] Em `documents.websocket.ts`, substituir `const message = JSON.parse(raw.toString())` por `WsClientMessageSchema.safeParse(JSON.parse(raw.toString()))`; em caso de falha, enviar `{ type: 'ERROR', code: 'INVALID_PAYLOAD', details: ... }` e abortar o processamento sem lançar `TypeError`.
  - [ ] Tipar o parâmetro `socket`/`connection` do `@fastify/websocket` sem `connection: unknown` + cast duplo `as WebSocket` (usar `SocketStream` / `WebSocket` conforme a versão `@fastify/websocket` v8 instalada).
  - [ ] Em `redis.service.ts:43`, trocar `catch (err: any)` por `catch (err: unknown)` com helper de extração de mensagem (`err instanceof Error ? err.message : String(err)`).

### Passo 1.3 — Tipagem estrita e discriminated unions no Frontend
* **Arquivos:**
  * `frontend/tsconfig.app.json`
  * `frontend/src/features/editor/types/collab.types.ts`
  * `frontend/src/features/editor/hooks/useCollabWebSocket.ts`
* **Tarefas:**
  - [ ] Criar `ServerWsMessage` (discriminated union) e `ClientWsMessage` em `collab.types.ts` (ou `wsProtocol.schema.ts` validando com `zod` que já está instalado no frontend).
  - [ ] Alinhar `SnapshotRestoredPayload.files` para usar `ProjectFile[]` (importado de `files.types.ts`) ou o DTO exato de resposta do backend.
  - [ ] Tipar `CollabUpdateJSON` com o formato exato de `ChangeSet.toJSON()` e `effects?`.
  - [ ] Padronizar todos os refs de timer (`activeEditorTimeoutRef`, `fileSaveDebounceRef`, `linePositionsDebounceRef`, `contentDebounceRef`, `operationsDebounceRef`) com `ReturnType<typeof window.setTimeout> | null` usando sempre `window.setTimeout` / `window.clearTimeout` (evitando colisão com `@types/node`).
  - [ ] Habilitar `"strict": true` em `frontend/tsconfig.app.json` e corrigir eventuais erros acusados na feature `/editor` (e verificar se há impactos globais antes de commitar).

**Critério de Aceite da Fase 1:** `cd backend && npm run build` e `cd frontend && npm run build` passam com zero `any` implícitos na feature `/editor`; payloads inválidos enviados ao WS retornam `INVALID_PAYLOAD` sem crashar o socket.

---

## Fase 2 — Motor OT Colaborativo no Backend (Mutex, Epoch, Rebase & Memória)

**Problemas resolvidos:** `C4` (deduplicação/gaps), `C5` (conflito versão PG vs versão OT e perda em restart/eviction), `C6` (race conditions em `pushUpdates`/`flushCheckpoint`), `C7` (cache quente vs `updateProjectFileContent`), `M4` (crescimento de memória, leak de `commentsMap`, `setInterval` global e inflação de JSONB).

### Passo 2.1 — Separar `snapshotVersion` (Postgres) de `collabVersion` (OT) e introduzir `collabEpoch`
* **Arquivo:** `backend/src/modules/documents/documents.service.ts`
* **Tarefas:**
  - [ ] Em `ActiveDocState` e `ActiveFileCollab`, nomear explicitamente:
    - `persistedVersion: number` (versão do snapshot/documento no Postgres);
    - `collabEpoch: string` (`randomUUID()` gerado sempre que o documento é carregado na memória ativa ou restaurado via `restoreSnapshot`);
    - `updates: Update[]` (histórico OT da época atual, onde a versão OT do arquivo é `updates.length + baseOffset`).
  - [ ] Garantir que `getDocument(id)` retorne dados consistentes em qualquer chamada (primeira carga ou carga quente), sem misturar `doc.version` (Postgres) com `active.updates.length` (OT).
  - [ ] Incluir `collabEpoch` no `SYNC_INIT` (`documents.websocket.ts`), no `RECONCILE_SYNC` e no `SNAPSHOT_RESTORED`.

### Passo 2.2 — Implementar Mutex/Fila sequencial por `documentId` no Backend
* **Arquivo:** `backend/src/modules/documents/documents.service.ts` (ou futuro `CollabLockManager`)
* **Tarefas:**
  - [ ] Criar helper `withDocumentLock<T>(documentId: string, fn: () => Promise<T>): Promise<T>` encadeando Promises em um `Map<string, Promise<unknown>>` (limpando a entrada ao finalizar o último item).
  - [ ] Envolver `pushUpdates`, `flushCheckpoint`, `restoreSnapshot`, `updateProjectFileContent` (por `documentId`) e `evictInactiveDocs` (quando tocar o documento) com `withDocumentLock`.
  - [ ] Remover a condição de corrida na criação lazy de `fileCollab` (`await this.listProjectFiles(documentId)` dentro de `pushUpdates`): como está sob o lock do documento, duas requisições simultâneas nunca sobrescreverão `filesCollab`.

### Passo 2.3 — Corrigir `flushCheckpoint` (Atomicidade em memória + redução de JSONB)
* **Arquivos:**
  * `backend/src/modules/documents/documents.service.ts`
  * `backend/src/modules/documents/documents.repository.ts`
* **Tarefas:**
  - [ ] Em `flushCheckpoint`:
    - Capturar `const opsToFlush = active.pendingOps;` e `const nextPersistedVersion = active.persistedVersion + 1;` **sem mutar `active.persistedVersion` nem zerar `active.pendingOps` antes do `await`**.
    - Somente **após** `saveCheckpoint(...)` concluir com sucesso: atualizar `active.persistedVersion = nextPersistedVersion` e `active.pendingOps = Math.max(0, active.pendingOps - opsToFlush)`.
    - Se `saveCheckpoint` falhar por erro transitório (não `'Conflict'`), reagendar o debounce timer se `active.pendingOps > 0` para não perder persistência.
  - [ ] Otimizar o manifesto de snapshots (`M4`):
    - Evitar duplicar o `content` inteiro de arquivos secundários inalterados ou armazenar conteúdo de texto via dedup por `contentHash` (ou limitar snapshot automático de texto completo apenas aos arquivos modificados / intervalo configurável), mantendo compatibilidade com `restoreSnapshot`.

### Passo 2.4 — Corrigir `pushUpdates`, `rebaseUpdates` e respostas de `PULL_UPDATES_RESPONSE`
* **Arquivos:**
  * `backend/src/modules/documents/documents.service.ts`
  * `backend/src/modules/documents/documents.websocket.ts`
* **Tarefas:**
  - [ ] Validar `epoch` e limites de `clientVersion` dentro de `pushUpdates`:
    - Se `clientEpoch !== active.collabEpoch` ou `clientVersion > targetUpdates.length` ou `clientVersion < baseRetainedVersion`: rejeitar com erro tipado (`CollabEpochMismatchError` / `RESYNC_REQUIRED`), levando o WS a enviar o estado canônico atualizado (`RESYNC_STATE` com `content`, `version`, `epoch`).
  - [ ] Corrigir retorno ao remetente em `documents.websocket.ts`:
    - Mesmo quando `result.rebasedUpdates.length === 0` (updates deduplicados), enviar ao remetente `updates: service.getUpdatesSince(documentId, targetFile, clientVersion)` com `fromVersion: clientVersion` e `version: result.newVersion` para destravar `unconfirmed` no cliente.
  - [ ] Incluir `fromVersion` e `epoch` em todas as mensagens `PULL_UPDATES_RESPONSE` enviadas por broadcast para que clientes atrasados detectem gaps imediatamente.
  - [ ] Compactação segura de `updates[]` (`M4`): definir limite máximo retido por arquivo (ex: últimos `N` updates + `baseRetainedVersion`), devolvendo `RESYNC_REQUIRED` se um cliente muito defasado pedir `PULL_UPDATES` abaixo de `baseRetainedVersion`.

### Passo 2.5 — Corrigir ciclo de vida de `updateProjectFileContent`, `evictInactiveDocs` e `setInterval`
* **Arquivos:**
  * `backend/src/modules/documents/documents.service.ts`
  * `backend/src/modules/documents/documents.websocket.ts`
* **Tarefas:**
  - [ ] Em `updateProjectFileContent(fileId, content)`: se o documento estiver em `activeDocs`, atualizar/reiniciar `filesCollab` (ou rejeitar alteração REST enquanto houver sessão ativa caso deva passar pelo WS) e notificar a sala.
  - [ ] Em `evictInactiveDocs`: também limpar `this.commentsMap.delete(docId)` quando o documento for evictado e não tiver clientes na sala.
  - [ ] Mover o `setInterval` de eviction do escopo de módulo de `documents.websocket.ts` para dentro do ciclo de vida do plugin Fastify (`fastify.addHook('onClose', () => clearInterval(evictInterval))`) e fazer `await service.flushAllActiveDocs()` no shutdown.

**Critério de Aceite da Fase 2:** Testes no `documents.service.test.ts` validam: (1) concorrência paralela em arquivos secundários via `Promise.all`; (2) falha transitória de `saveCheckpoint` sem corromper `persistedVersion`; (3) rejeição de `clientVersion > serverVersion` / `epoch` divergente; (4) deduplicação retornando updates faltantes ao remetente.

---

## Fase 3 — Motor OT Colaborativo no Frontend (ViewPlugin Único, `clientID`, `Map<EditorState>`, Gap Recovery)

**Problemas resolvidos:** `C1`, `C2`, `C4` (batching + gap recovery), `C7` (multi-arquivo sem unmount), `M1` (fila cega/reconexão).

### Passo 3.1 — Corrigir `collabPushPlugin` (Único ponto de push + Lock Assíncrono + `clientID` real)
* **Arquivo:** `frontend/src/features/editor/extensions/collab/collabExtension.ts`
* **Tarefas:**
  - [ ] Remover completamente `tryPush()` e `isPushingRef` de `CodeMirrorEditor.tsx` — deixar **apenas** `collabPushPlugin` como responsável por enviar updates.
  - [ ] Usar `getClientID(this.view.state)` importado de `@codemirror/collab` na serialização dos updates.
  - [ ] Transformar `pushing` em estado assíncrono real (`inFlight`):
    - Ao disparar `onPush(file, version, updates, epoch)`, manter `this.pushing = true` até o servidor confirmar (ou falhar/dar timeout, ex: 5s, para retry seguro).
    - Expor método/efeito (ex: `acknowledgePush()` / chamada após `receiveUpdates`) que seta `this.pushing = false` e, se `sendableUpdates(this.view.state).length > 0`, dispara o próximo lote imediatamente.
    - Bloquear push enquanto `!isConnected()` ou enquanto houver resync em andamento.

### Passo 3.2 — Remover `clientID: currentUserId || 'anon'` do `collab(...)`
* **Arquivo:** `frontend/src/features/editor/components/CodeMirrorEditor.tsx`
* **Tarefas:**
  - [ ] Alterar `collab({ startVersion: collabVersion || 0 })` omitindo `clientID` (deixando o `@codemirror/collab` gerar um ID único por instância) ou gerando `${currentUserId || 'anon'}:${crypto.randomUUID()}` único por sessão de `EditorState`.

### Passo 3.3 — Eliminar `incomingCollabUpdates` via `useState` e implementar Gap Recovery (`PULL_UPDATES`)
* **Arquivos:**
  * `frontend/src/features/editor/context/CollabEditorContext.tsx`
  * `frontend/src/features/editor/hooks/useCollabWebSocket.ts`
  * `frontend/src/features/editor/components/CodeMirrorEditor.tsx`
* **Tarefas:**
  - [ ] Substituir `setIncomingCollabUpdates({ ..., timestamp: Date.now() })` por um barramento/callback imperativo direto (ex: `collabUpdatesListenerRef` ou store por arquivo) para garantir entrega ordenada sem perda por React batching.
  - [ ] Ao receber `PULL_UPDATES_RESPONSE { file, epoch, fromVersion, version, updates }`:
    1. Verificar se `epoch` bate com o `epoch` local; se divergir, solicitar `REQUEST_RECONCILE` / resync completo.
    2. Comparar `fromVersion` com `syncedVer = getSyncedVersion(targetState)`:
       - Se `fromVersion === syncedVer`: aplicar `receiveUpdates(targetState, parsedUpdates)` normalmente.
       - Se `fromVersion < syncedVer`: recortar o slice `updates.slice(syncedVer - fromVersion)` (caso seja resposta parcial já parcialmente aplicada) antes de chamar `receiveUpdates`; se resultar vazio, apenas destravar `pushing` se necessário.
       - Se `fromVersion > syncedVer` (**Gap detectado**): enfileirar/disparar imediatamente `PULL_UPDATES { file, epoch, version: syncedVer }` para buscar os updates faltantes e **não** aplicar o pacote fora de ordem nem engolir exceção em `catch {}` silencioso!

### Passo 3.4 — Preservar `EditorState` por arquivo (`Map<string, EditorState>`) sem `key={activeFile}`
* **Arquivos:**
  * `frontend/src/features/editor/components/EditorWorkspace.tsx`
  * `frontend/src/features/editor/components/CodeMirrorEditor.tsx`
  * `frontend/src/features/editor/services/editorStateCache.ts`
  * `frontend/src/features/editor/context/CollabEditorContext.tsx`
* **Tarefas:**
  - [ ] Remover `key={`${activeFile}-${userId}`}` de `<CodeMirrorEditor>` (manter `key={documentId}` ou sem key de arquivo).
  - [ ] Manter um `Map<string, EditorState>` em memória (no controller/hook do editor) para todos os arquivos abertos na sessão:
    - Ao trocar `activeFile`, salvar o `view.state` atual no mapa e chamar `view.setState(targetState)` (preservando `collabField`, `unconfirmed`, undo/redo history e seleção).
    - Quando `PULL_UPDATES_RESPONSE` chegar para um `targetFile !== activeFile` que está no `Map<string, EditorState>`, aplicar `receiveUpdates(bgState, parsedUpdates)` diretamente no `EditorState` em background e salvar o novo `EditorState` no mapa!
    - Se `targetFile` não tiver `EditorState` no mapa ainda, atualizar `fileContents` e `fileCollabVersions` de forma atômica (ou buscar conteúdo fresco via API/WS ao abrir a aba).
  - [ ] Limpar/reavaliar `editorStateCache.ts` para não restaurar JSON sem `collabField` desatualizado.

### Passo 3.5 — Corrigir fila offline e reconexão em `useCollabWebSocket.ts`
* **Arquivo:** `frontend/src/features/editor/hooks/useCollabWebSocket.ts`
* **Tarefas:**
  - [ ] Não enfileirar `CURSOR_MOVE` nem `PUSH_UPDATES` antigos indiscriminadamente em `messageQueueRef` enquanto offline (`unconfirmed` já fica salvo com segurança dentro do `collabField` de cada `EditorState`!).
  - [ ] Na reconexão (`ws.onopen`): **aguardar o `SYNC_INIT`** antes de enviar qualquer mensagem de edição. No `SYNC_INIT`:
    - Se o `collabEpoch` for o mesmo da sessão anterior, disparar `PULL_UPDATES` a partir de `getSyncedVersion(state)` para cada arquivo aberto e em seguida retomar o `collabPushPlugin` para drenar `unconfirmed`.
    - Se o `collabEpoch` mudou (servidor reiniciou/evictou), realizar resync do documento preservando ou reconciliando alterações locais não confirmadas de forma explícita.
  - [ ] Estabilizar `safeSend` (usar `isOnlineRef` dentro do callback em vez de dependência `[isOnline]`, evitando recriação de `sendCursorMove` e disparo espúrio de `sendCursorMove(0, activeFile)`).
  - [ ] Implementar reconnect com backoff exponencial + jitter (ex: 1s → 2s → 4s → max 30s) e limpar `activeEditorTimeoutRef` no cleanup do `useEffect`.

**Critério de Aceite da Fase 3:** Testar com 2 abas do mesmo usuário + 1 usuário terceiro: (a) digitação simultânea rápida sem duplicação nem perda de caracteres; (b) queda simulada de rede (offline → digita → online) convergindo sem erros no console; (c) troca de abas entre `main.tex` e `.bib` preservando undo/redo e aplicando edições remotas em background.

---

## Fase 4 — Remoção do Legado Dual-Engine, Comentários, Cursores e Performance

**Problemas resolvidos:** `C3` (motor dual `APPLY_DELTA` + `reconcileContent`), `M2` (comentários/cursores sem `mapPos` e código morto), `M3` (O(N) `doc.toString()`, `Context.value` não memoizado, scroll layout).

### Passo 4.1 — Eliminar `APPLY_DELTA`, `applyRemoteDelta` e `reconcileContent`
* **Arquivos:**
  * `frontend/src/features/editor/context/CollabEditorContext.tsx`
  * `frontend/src/features/editor/components/CodeMirrorEditor.tsx`
  * `frontend/src/features/editor/components/EditorWorkspace.tsx`
  * `frontend/src/features/editor/hooks/useCollabWebSocket.ts`
  * `backend/src/modules/documents/documents.websocket.ts`
  * `backend/src/modules/documents/documents.service.ts`
* **Tarefas:**
  - [ ] Remover a chamada `reconcileListenerRef.current?.(rootPath, snapshot.content)` de `handleSnapshotSaved` em `CollabEditorContext.tsx` (um checkpoint salvo no banco **não** deve alterar o texto vivo do editor!).
  - [ ] Refatorar `handleInsertSnippet` para despachar uma transação CodeMirror diretamente no `EditorView` (na posição do cursor ou antes de `\end{document}`), deixando o `collabPushPlugin` sincronizá-la via `PUSH_UPDATES`.
  - [ ] Refatorar `EditorDiffViewer.onRestoreVersion` em `EditorWorkspace.tsx` para chamar `restoreSnapshot(snap.id)` via WS (`RESTORE_SNAPSHOT`) com confirmação do usuário; no evento `SNAPSHOT_RESTORED`, resetar os `EditorState`s com o conteúdo/versão/epoch restaurados.
  - [ ] Remover `APPLY_DELTA`, `DELTA_BROADCAST`, `ACK_DELTA`, `applyDelta`, `handleApplyLocalDelta`, `handleSecondaryDelta`, `applyRemoteDelta` e `reconcileContent` (verificar antes se `backend/scripts/test-1-collab-latency.ts` ou outros testes dependem de `applyDelta` e atualizá-los para `pushUpdates`).

### Passo 4.2 — Remapeamento em tempo real de Comentários e Cursores Remotos
* **Arquivos:**
  * `frontend/src/features/editor/extensions/comments/commentsExtension.ts`
  * `frontend/src/features/editor/extensions/cursors/remoteCursorsExtension.ts`
  * `backend/src/modules/documents/documents.service.ts`
  * `backend/src/modules/documents/documents.websocket.ts`
* **Tarefas:**
  - [ ] Em `commentsField.update(state, tr)`: quando `tr.docChanged`, remapear `from` e `to` de cada comentário (do arquivo atual) com `tr.changes.mapPos(c.from, 1)` e `tr.changes.mapPos(c.to, -1)` antes de reconstruir as decorações.
  - [ ] Em `remoteCursorsField.update(state, tr)`: quando `tr.docChanged`, remapear `cursor.position`, `selectionStart` e `selectionEnd` via `tr.changes.mapPos(...)`.
  - [ ] No backend (`documents.service.ts:416`), ajustar `comment.from`/`to` para **qualquer** `file` (não apenas `if (isMain && comments)`), usando `comment.file === file`.
  - [ ] Decidir e unificar o mecanismo de tooltip de comentário: remover o `selectionCommentTooltipField` morto em `commentsExtension.ts` **ou** adotá-lo no lugar do listener manual `mousedown`/`mouseup` em `CodeMirrorEditor.tsx`.

### Passo 4.3 — Otimizações de Performance no Frontend
* **Arquivos:**
  * `frontend/src/features/editor/components/CodeMirrorEditor.tsx`
  * `frontend/src/features/editor/context/CollabEditorContext.tsx`
* **Tarefas:**
  - [ ] Remover `onDocContentChangeRef.current?.(update.state.doc.toString())` a cada keystroke no `updateListener`; fornecer o texto atualizado sob demanda (ex: `getActiveDocContent()`) ou apenas com debounce quando realmente necessário para UI auxiliar (ex: `FileTreeSidebar` outline/sections).
  - [ ] Envolver o `value` do `CollabEditorContext.Provider` em `useMemo(...)` (ou separar `CollabStateContext` de `CollabActionsContext` para que componentes que só disparam ações ou leem `isConnected` não re-renderizem a cada `CURSOR_UPDATE`).
  - [ ] Conectar listener de `scroll` (throttled com `requestAnimationFrame`) em `view.scrollDOM` para `updateLinePositions` alinhar corretamente os comentários na `ReviewSidebar`.
  - [ ] Remover props/parâmetros mortos (`_version`, `_pendingCommentSelection`, `_view`) e resolver os `eslint-disable-next-line react-hooks/exhaustive-deps`.

**Critério de Aceite da Fase 4:** Zero chamadas a `APPLY_DELTA` ou `Transaction.remote` fora de `receiveUpdates`; comentários e cursores remotos acompanham edições instantaneamente sem salto visual; `value` do Context memoizado.

---

## Fase 5 — Segurança (WS Auth, RBAC, IDOR) & Escala Multi-Pod

**Problemas resolvidos:** `C8` (auth fail-open, RBAC ausente, token em URL, IDOR), `C9` (split-brain multi-pod e lease fail-open).

### Passo 5.1 — Autenticação estrita e RBAC no WebSocket
* **Arquivos:**
  * `backend/src/modules/documents/documents.websocket.ts`
  * `frontend/src/features/editor/hooks/useCollabWebSocket.ts`
* **Tarefas:**
  - [ ] Exigir JWT válido no handshake do `/ws/documents/:documentId`: se ausente, expirado ou inválido, fechar imediatamente o socket (`socket.close(4001, 'Unauthorized')`) **antes** de adicionar à sala, adquirir lease ou enviar `SYNC_INIT`.
  - [ ] Validar autorização do usuário autenticado no projeto/documento (`documentId`) no handshake (ex: verificar membership / permissão de leitura vs escrita).
  - [ ] Aplicar matriz RBAC nas mensagens recebidas:
    - `VIEWER`: bloquear `PUSH_UPDATES`, `ADD_COMMENT` (se não revisor), `RESOLVE_COMMENT`, `DELETE_COMMENT`, `RESTORE_SNAPSHOT` com erro `FORBIDDEN`.
    - `DELETE_COMMENT`: permitir apenas ao autor do comentário ou `ADMIN`/`MANAGER`.
    - `RESTORE_SNAPSHOT`: restringir a papéis autorizados autenticado em qualquer ambiente (não apenas `NODE_ENV === 'production'`).
  - [ ] Remover exposição do JWT na query string (`?token=...`) em `useCollabWebSocket.ts` — utilizar cookie `HttpOnly` (`accessToken` já suportado pelo backend em `documents.websocket.ts:110`) ou subprotocol/ticket efêmero de uso único.

### Passo 5.2 — Proteger Rotas REST e corrigir IDOR em arquivos
* **Arquivos:**
  * `backend/src/modules/documents/documents.routes.ts`
  * `backend/src/modules/documents/documents.controller.ts`
  * `backend/src/modules/documents/documents.service.ts`
  * `backend/src/modules/documents/documents.repository.ts`
* **Tarefas:**
  - [ ] Adicionar `preHandler: [verifyJwt]` (de `backend/src/middlewares/auth.middleware.ts`) nas rotas de `documentsRoutes`, além de validação de acesso ao `documentId` e RBAC para mutações (`create`, `upload`, `delete`, `flush`, `updateFileContent`).
  - [ ] Em `getProjectFileRaw`, `deleteProjectFile`, `getFileContent` e `updateProjectFileContent`, passar `(documentId, fileId)` até o repositório e validar `file.documentId === documentId` (lançando 404/403 caso não pertença ao documento).
  - [ ] Remover a lógica de negócio do controller (`createFromZip` e `uploadFile` validação de extensão/MIME; `getFileContent` usando `listProjectFiles().find(...)`) movendo-a para o Service/Repository.

### Passo 5.3 — Eliminar Split-Brain Multi-Pod
* **Arquivos:**
  * `backend/src/modules/documents/documents.websocket.ts`
  * `backend/src/infra/redis/redis.service.ts`
* **Tarefas:**
  - [ ] Definir estratégia explícita para multi-pod:
    - **Opção A (Sticky Session + Fail-Closed Lease):** Configurar affinity por `documentId` no Ingress/Nginx/K8s + se `lease.acquired === false` (e o dono for outro Pod ativo), fechar com código customizado de redirect/retry ou fazer proxy WS/forward; em produção, se Redis estiver indisponível, não assumir `acquired: true` silenciosamente sem fallback seguro.
    - **Opção B (Redis Pub/Sub + Lock Distribuído):** Se conexões de um mesmo `documentId` puderem cair em pods diferentes, usar Redis Streams/PubSub para propagar broadcasts entre salas e eleger um único pod writer (via lease) para processar `pushUpdates` via RPC/Redis.

**Critério de Aceite da Fase 5:** Conexões WS sem JWT válido são encerradas com `4001`; `VIEWER` não consegue mutar documento; rotas REST exigem JWT; tentativa de acessar `fileId` de outro `documentId` retorna `404`/`403`.

---

## Fase 6 — Refatoração SOLID, Conformidade com Regras do Repo e Validação Final

**Problemas resolvidos:** Violações de SRP, DIP, `architecture-standards.md` e `fastify-zod-routes.md`.

### Passo 6.1 — Decompor `DocumentsService` (SRP & DIP)
* **Arquivos:** `backend/src/modules/documents/` (novos arquivos coesos no módulo ou serviços internos)
* **Tarefas:**
  - [ ] Extrair responsabilidades de `DocumentsService` (1.134 linhas) em classes menores com DI via Parameter Properties:
    - `CollabEngineService`: estado em memória (`activeDocs`), `withDocumentLock`, `pushUpdates`, `getUpdatesSince`, `collabEpoch`.
    - `DocumentCheckpointService`: debounce/maxWait timers, `flushCheckpoint`, `restoreSnapshot`, `evictInactiveDocs`.
    - `ProjectFilesService`: upload/download/delete via interface `IObjectStorage` (desacoplando `infra/minio.ts`), criação/listagem de arquivos de texto.
    - `LatexCompilerService`: montagem do manifesto de compilação, chamada HTTP ao `compiler`, emissão de eventos via interface `ITelemetryBus`.
    - `ReviewCommentsService`: CRUD e remapeamento de comentários em memória + persistência.
  - [ ] Manter `DocumentsController` e `documentsWebSocketPlugin` recebendo instâncias/fábricas via parâmetro com default (Parameter Properties DI), eliminando acoplamento rígido a singletons globais.

### Passo 6.2 — Adequar `documents.routes.ts` e `documents.controller.ts` ao padrão `fastify-zod-routes.md`
* **Arquivos:**
  * `backend/src/modules/documents/documents.routes.ts`
  * `backend/src/modules/documents/documents.controller.ts`
  * `backend/src/modules/documents/documents.websocket.ts`
* **Tarefas:**
  - [ ] Remover todas as anotações manuais `FastifyRequest<{ Params: ...; Body: ... }>` no `DocumentsController`, usando inferência automática do `FastifyPluginAsyncZod` / schemas Zod.
  - [ ] Adicionar `security: [{ bearerAuth: [] }]` e schemas de `response` completos (inclusive erros `400`/`401`/`403`/`404`) em todas as rotas de `documentsRoutes`.
  - [ ] Alterar `documentsWebSocketPlugin` para `FastifyPluginAsyncZod`.

### Passo 6.3 — Decompor `CodeMirrorEditor.tsx` e `CollabEditorContext.tsx` no Frontend (SRP)
* **Arquivos:** `frontend/src/features/editor/`
* **Tarefas:**
  - [ ] Extrair do `CodeMirrorEditor.tsx`:
    - `useCodeMirrorInstance` / `createEditorExtensions` (montagem modular de extensões + gerenciamento do `Map<string, EditorState>`).
    - `useCommentLayoutPositions` (cálculo de coordenadas/scroll para `ReviewSidebar`).
    - `useTextSelectionPopup` (ou usar `selectionCommentTooltipField` nativo do CodeMirror).
  - [ ] Separar `CollabEditorContext` em contextos coesos (ou hooks dedicados): estado de arquivos/abas, estado de compilação/histórico e ações de colaboração/comentários.

### Passo 6.4 — Suíte de Testes e Verificação End-to-End
* **Comandos de Verificação:**
  - [ ] **Backend:**
    - Adicionar testes unitários e de integração em `backend/src/modules/documents/` cobrindo: validação Zod WS, mutex concorrente, `collabEpoch` mismatch/resync, RBAC WS/REST e IDOR em arquivos.
    - Executar:
      ```bash
      cd backend && npm run lint && npm run build && npm test
      ```
  - [ ] **Frontend:**
    - Adicionar testes em `frontend/src/features/editor/` para `collabPushPlugin` (in-flight lock, `getClientID`, gap recovery via `PULL_UPDATES`, troca de abas com `Map<string, EditorState>`).
    - Executar:
      ```bash
      cd frontend && npm run lint && npm run build && npm test
      ```

---

## Fase 7 — Correções Pós-Auditoria (`@codemirror/collab`, Consistência dos 3 Estados & Multi-Pod)

**Contexto:** Auditoria do código real após as Fases 1–6 confrontou a implementação vigente com as invariantes do `@codemirror/collab` e com a separação estrita dos **3 estados** (`getSyncedVersion` no cliente, autoridade em RAM no pod dono e persistência durável no PostgreSQL).

### Passo 7.1 — Corrigir `resyncFileState` (`clearAll`), preservação de `unconfirmed` e abertura atômica de arquivos secundários (`A1`, `A2`)
* **Arquivos:**
  * `frontend/src/features/editor/components/CodeMirrorEditor.tsx`
  * `frontend/src/features/editor/context/CollabEditorContext.tsx`
  * `backend/src/modules/documents/services/project-files.service.ts`
  * `backend/src/modules/documents/documents.routes.ts`
  * `backend/src/modules/documents/documents.schema.ts`
  * `frontend/src/features/editor/services/editor.service.ts`
* **Tarefas:**
  - [x] **`A1` — `resyncFileState` seguro com aba secundária ativa:**
    - Em `SNAPSHOT_RESTORED` (`CollabEditorContext.tsx`), localizar o conteúdo restaurado da aba ativa (`activeFile`) em `payload.files` (fazendo fallback para `rootPath` apenas se o arquivo não existir mais no snapshot restaurado) antes de recriar o `EditorState`.
    - Em reconexão com mudança de `collabEpoch` (`handleSyncInit`), se `activeFile !== rootPath`, sincronizar o conteúdo/versão do arquivo secundário ativo em vez de sobrescrevê-lo com `doc.content` (`main.tex`).
    - Antes de substituir qualquer `EditorState` no `fileStatesRef`, verificar `sendableUpdates(oldState)`: se houver edições locais não confirmadas (`unconfirmed`), preservar/reaplicar o diff local como transação sobre a nova base canônica `(canonicalContent, newVersion)` (empurrando-o para `unconfirmed` da nova época em vez de descartar texto digitado offline).
  - [x] **`A2` — Snapshot + versão atômicos ao abrir arquivo secundário:**
    - Estender `GET /documents/:documentId/files/:fileId/content` (executando sob `withDocumentLock`) para retornar `{ id, path, content, version, epoch }`, eliminando a janela de corrida entre conteúdo REST e `fileCollabVersions` via WS.
    - No `useEffect` de hidratação tardia em `CodeMirrorEditor.tsx`, exigir `sendableUpdates(currentState).length === 0` antes de recriar `EditorState`.
    - Evitar que `handleRemoteCollabUpdates` apague `fileContents['*.bib']` quebrando `bibContent` no `EditorWorkspace`.

### Passo 7.2 — Preservar `PULL_UPDATES` antes de reset e corrigir fonte de verdade de comentários e cache de lint (`A3`, `A4`)
* **Arquivos:**
  * `frontend/src/features/editor/components/CodeMirrorEditor.tsx`
  * `frontend/src/features/editor/context/CollabEditorContext.tsx`
  * `frontend/src/features/editor/services/editorStateCache.ts` (removido)
* **Tarefas:**
  - [x] **`A3` — Evitar reset destrutivo em `RECONCILE_SYNC` quando `collabEpoch` não mudou:** priorizar `PULL_UPDATES` desde `getSyncedVersion(state)` na mesma época, reservando `EditorState.create` apenas para mudança de `collabEpoch`, versão fora da janela `[baseVersion..head]` ou `SNAPSHOT_RESTORED`.
  - [x] **`A4` — Consistência de `commentsField` vs React state & cache de lint:**
    - Impedir que `setCommentsEffect.of(comments)` em `CodeMirrorEditor.tsx` sobrescreva `from`/`to` já remapeados localmente via `tr.changes.mapPos` quando apenas metadados (`replies`/`status`) ou outro comentário mudou.
    - Incluir `activeFile` na chave de `lastGrammarResultRef` (`${activeFile}\0${spellLang}\0${maskedText}`).
    - Remover arquivo morto `editorStateCache.ts` e o método morto `applyTextInsertOrDeleteAsCollab` em `documents.service.ts`.

### Passo 7.3 — Blindar Fencing no PostgreSQL, revogação de Lease em RAM e `evictInactiveDocs` (`A5`, `A6`, `A7`)
* **Arquivos:**
  * `backend/src/modules/documents/documents.repository.ts`
  * `backend/src/modules/documents/documents.websocket.ts`
  * `backend/src/modules/documents/services/collab-engine.service.ts`
  * `backend/src/modules/documents/services/project-files.service.ts`
  * `backend/src/infra/redis/redis.service.ts`
* **Tarefas:**
  - [x] **`A5` — Fencing SQL incondicional e aquisição sob lock:**
    - Em `PrismaDocumentsRepository.saveCheckpoint`, exigir `WHERE "id" = ... AND "ownerGeneration" = ... AND "currentVersion" = ...` para qualquer `expectedOldVersion > 0` e `ownerGeneration >= 0` (removendo o fallback sem fencing quando `ownerGeneration === 0`).
    - Em `documents.websocket.ts`, adquirir `acquireDocumentOwnership` dentro de `withDocumentLock(documentId)` e encerrar o socket caso lease ou ownership falhem (sem engolir exceção com `console.warn`).
  - [x] **`A6` — Revogação imediata de posse quando `renewDocumentLease` falha + `REDIS_FAIL_CLOSED`:**
    - Tratar retorno `false` (e falhas persistentes) de `redis.renewDocumentLease` no heartbeat: tentar `flushCheckpoint`, remover de `activeDocs`, encerrar a sala WS e impedir que o pod destronado aceite novos `PUSH_UPDATES` em RAM (Estado 2).
    - Em `CollabEngineService.pushUpdates`, validar posse ativa do pod antes de aceitar updates em RAM (`ownershipRevoked`).
    - Em `RedisService.acquireDocumentLease`, respeitar `REDIS_FAIL_CLOSED === 'true'` também dentro do bloco `catch`.
  - [x] **`A7` — `evictInactiveDocs` seguro e sincronia REST -> WS de arquivos secundários:**
    - Envolver `evictInactiveDocs` com `withDocumentLock(docId, ...)` e pular documentos que ainda tenham sala WS ativa (`hasActiveRoom`), atualizando `lastActiveAt` também em `getDocument`/`getActiveFileContent`/`getUpdatesSince`.
    - Em `updateProjectFileContent` via REST, emitir `FILE_CONTENT_UPDATED` para a sala WS e evitar invalidar `collabEpoch` de `main.tex` ao editar um arquivo secundário.

### Passo 7.4 — Multi-Pod sem loop `4009` e visibilidade explícita dos 3 Estados (`A8`, `A9`)
* **Arquivos:**
  * `k8s/manifests/backend-cluster.yaml`
  * `backend/src/infra/redis/redis.service.ts`
  * `backend/src/modules/documents/documents.websocket.ts`
  * `backend/src/modules/documents/documents.controller.ts`
  * `backend/src/modules/documents/documents.routes.ts`
  * `frontend/src/features/editor/hooks/useCollabWebSocket.ts`
  * `frontend/src/features/editor/context/CollabEditorContext.tsx`
* **Tarefas:**
  - [x] **`A8` — Roteamento Multi-Pod compatível com `replicas: 2` (`NodePort: 30080`):**
    - Expor `POD_IP` (`status.podIP`) e `REDIS_FAIL_CLOSED: "true"` em `k8s/manifests/backend-cluster.yaml`.
    - Registrar `ownerUrl` (`http://${POD_IP}:${PORT}`) no Redis e implementar **Pod-to-Pod relay/proxy** para WS (`/ws/documents/:documentId`) e endpoints REST quentes (`/documents/:id`, `/files`, `/files/:fileId/content`, `/flush`, `/compile`) quando o documento pertencer a outro pod ativo — eliminando split-brain e o loop `4009` sob `sessionAffinity: ClientIP` sem trafegar teclas no Redis.
    - Tratar falhas transitórias de `4009` no `useCollabWebSocket.ts` respeitando backoff exponencial com limite máximo de tentativas consecutivas.
  - [x] **`A9` — Separação de ACK RAM vs Persistência PG na UI (`PERSISTENCE_ACK`):**
    - Tratar explicitamente `PERSISTENCE_ACK` em `useCollabWebSocket.ts` e `CollabEditorContext.tsx` como confirmação do Estado 3 (PostgreSQL), mantendo `saveStatus` em `'pending_debounce'` enquanto `PULL_UPDATES_RESPONSE` confirmar apenas Estado 1/2 (`status === 'pending_debounce'`), inclusive para edições de coautores.

### Passo 7.5 — Suíte de Testes Pós-Auditoria & Alinhamento Final
* **Tarefas:**
  - [x] Adicionar testes no Frontend para: `resyncFileState` com aba secundária ativa, `rebaseUnconfirmedOverContent` preservando `unconfirmed` e `commentsField` sem regressão de `mapPos` após `setCommentsEffect`.
  - [x] Adicionar testes no Backend para: `CollabOwnershipLostError`, `REDIS_FAIL_CLOSED`, `evictInactiveDocs` com sala ativa/lock, `getProjectTextFileContent`/`updateProjectFileContent` atômico + `onFileContentUpdated`, e compactação além de `MAX_RETAINED_UPDATES = 500`.
  - [x] Executar `eslint` nos módulos alterados, `frontend` `npm run lint && npm run build && npm test` e `backend` `npm test` (observando os 2 erros pré-existentes de `tsc` em `backend/src/modules/projects/`).

---

## Fase 8 — Desacoplamento entre Autosave Durável (3s) e Histórico de Versões (Padrão Overleaf)

**Problemas resolvidos:** `H1` (criação de `DocumentSnapshot` e inflação JSONB a cada pausa de 3s / 15s / 50 teclas), `H2` (botão *"Salvar Versão"* retornando `null` quando `pendingOps === 0` após autosave), `H3` (duplicação de snapshot na UI entre resposta REST e WS `SNAPSHOT_SAVED`) e `H4` (ausência de rótulos manuais *Labels* e filtro *Todas | Nomeadas* na `HistorySidebar`).

### Passo 8.1 — Backend: Separar `flushAutosave` silencioso de `DocumentSnapshot` por Sessão & Labels (`H1`, `H2`)
* **Arquivos:**
  * `backend/src/modules/documents/documents.schema.ts`
  * `backend/src/modules/documents/documents.repository.ts`
  * `backend/src/modules/documents/services/collab-engine.service.ts`
  * `backend/src/modules/documents/services/document-checkpoint.service.ts`
  * `backend/src/modules/documents/documents.service.ts`
  * `backend/src/modules/documents/documents.controller.ts`
  * `backend/src/modules/documents/documents.routes.ts`
  * `backend/src/modules/documents/documents.websocket.ts`
* **Tarefas:**
  - [x] **`H1` — Autosave silencioso + Timers de Sessão:**
    - Tornar `CheckpointFlushData.snapshot` opcional em `PrismaDocumentsRepository.saveCheckpoint`: quando omitido, persiste atomicamente `Project.currentVersion` (com fencing `ownerGeneration`) e `ProjectFile` sem inserir em `DocumentSnapshot`.
    - Nos gatilhos curtos (`3s` inativo, `15s` contínuo, `50` ops), chamar `flushAutosave(documentId)` e emitir `PERSISTENCE_ACK` (`snapshotId` opcional) na sala WS.
    - Controlar `hasUnsnapshottedChanges` + timers de sessão (`SESSION_SNAPSHOT_IDLE_MS = 5 min`, `SESSION_SNAPSHOT_MAX_WAIT_MS = 30 min`) e fechamento de sala WS / eviction / `SIGTERM` (`flushAllActiveDocs`) para consolidar 1 único `DocumentSnapshot` (`reason: 'session_checkpoint'`) por sessão de escrita.
  - [x] **`H2` — Versão Manual Nomeada (*Labels*) mesmo com `pendingOps === 0`:**
    - Aceitar `{ label?: string }` em `POST /documents/:documentId/flush` (`FlushDocumentBodySchema`).
    - Permitir criação de `DocumentSnapshot` (`reason: label ? 'label:' + label : 'manual'`, `manifest.label`) mesmo quando `pendingOps === 0` ou quando o documento não estiver em `activeDocs`, emitindo `SNAPSHOT_SAVED` para a sala WS.

### Passo 8.2 — Frontend: Rótulos Manuais (*Labels*), Filtro *Todas | Nomeadas* e Deduplicação (`H3`, `H4`)
* **Arquivos:**
  * `frontend/src/features/editor/types/collab.types.ts`
  * `frontend/src/features/editor/services/editor.service.ts`
  * `frontend/src/features/editor/hooks/useFlushDocumentMutation.ts`
  * `frontend/src/features/editor/hooks/useCollabWebSocket.ts`
  * `frontend/src/features/editor/context/CollabEditorContext.tsx`
  * `frontend/src/features/editor/components/HistorySidebar.tsx`
* **Tarefas:**
  - [x] **`H3` — Deduplicação e `PERSISTENCE_ACK` autônomo:**
    - Aceitar `snapshotId?: string` opcional em `PERSISTENCE_ACK` e atualizar `saveStatus = 'synced'` + `documentData.version` mesmo sem `SNAPSHOT_SAVED`.
    - Deduplicar inserções em `setSnapshots` por `snapshot.id` em `handleSnapshotSaved` e `handleManualFlush`.
  - [x] **`H4` — UX estilo Overleaf na `HistorySidebar` & `getSnapshots` com preservação de marcos:**
    - Adicionar campo compacto de rótulo opcional ao clicar em *"Salvar Versão"* (ex.: *"Introdução revisada"*, *"Submissão IEEE"*).
    - Adicionar filtro **Todas | Nomeadas** e badges diferenciados para versões nomeadas (`label:...`), manuais, sessões consolidadas e versão inicial.
    - Atualizar `PrismaDocumentsRepository.getSnapshots` para unir até 100 sessões recentes com 100% dos marcos (`versao_inicial`, `manual`, `label:*`, `rollback_snapshot_*`) em vez de truncar cegamente em `take: 30`.
  - [x] **`H5` — Handshake WS Single-Flight (Frontend) & Abertura Atômica de Sala sob `withDocumentLock` (Backend):**
    - Em `useCollabWebSocket.ts`, proteger `connect()` com `connectingInFlight` + `AbortController` no `issueWsTicket` e acionar reconexão de rede apenas na transição `offline -> online` (`!wasOnline && isOnline`).
    - Em `documents.websocket.ts`, serializar checagem de sala vazia, `acquireDocumentLease`, `acquireDocumentOwnership`, `getDocument` e inserção em `documentRooms` sob `withDocumentLock(documentId)`, além de revalidar `latestRoom.size === 0` antes de `releaseDocumentLease` no `close`.

### Passo 8.3 — Testes Automatizados & Revalidação de Benchmarks
* **Tarefas:**
  - [x] Adicionar testes unitários validando: autosave silencioso sem inflar `DocumentSnapshot`, consolidação de sessão e criação de versão nomeada com `pendingOps === 0`.
  - [x] Executar `lint`, `build`, `npm test` (Frontend e Backend) e `npm run benchmarks`.

---

## Matriz de Rastreabilidade (Problema → Fase)

| ID | Problema Apontado | Fase / Passo |
| :--- | :--- | :--- |
| **C1** | `clientID` igual a `userId`/`'anon'` quebra multi-aba | Fase 3 (Passo 3.1, 3.2) |
| **C2** | Push duplicado + `pushing` síncrono sem ACK | Fase 3 (Passo 3.1) |
| **C3** | Motor dual (`APPLY_DELTA`, `reconcileContent`) polui `unconfirmed` | Fase 4 (Passo 4.1) |
| **C4** | Gaps no `PULL_UPDATES_RESPONSE`, deduplicação trava `unconfirmed` e state batching | Fase 2 (Passo 2.4) + Fase 3 (Passo 3.3) |
| **C5** | Versão PG vs OT misturadas + perda em restart/eviction | Fase 2 (Passo 2.1, 2.4) |
| **C6** | Race conditions em `pushUpdates` e `flushCheckpoint` | Fase 2 (Passo 2.2, 2.3) |
| **C7** | Troca de abas desmonta editor e dessincroniza arquivos secundários | Fase 2 (Passo 2.5) + Fase 3 (Passo 3.4) |
| **C8** | Auth WS fail-open, RBAC ausente, token na URL e IDOR REST | Fase 5 (Passo 5.1, 5.2) |
| **C9** | Split-brain multi-pod e Redis lease fail-open | Fase 5 (Passo 5.3) + Fase 7 (Passo 7.3, 7.4) |
| **M1** | Fila offline cega, `safeSend` instável e reconnect sem backoff | Fase 3 (Passo 3.5) |
| **M2** | Comentários/cursores sem `mapPos` e código morto | Fase 4 (Passo 4.2) |
| **M3** | `doc.toString()` por keystroke, Context `value` sem `useMemo`, scroll | Fase 4 (Passo 4.3) |
| **M4** | Snapshots JSONB inchados, `updates[]` infinito, leak em `commentsMap`, `setInterval` global | Fase 2 (Passo 2.3, 2.4, 2.5) |
| **A1** | `resyncFileState` (`clearAll`) sobrescreve aba secundária ativa e descarta `unconfirmed` | Fase 7 (Passo 7.1) |
| **A2** | Abertura de arquivo secundário via REST + versão via WS sem atomicidade | Fase 7 (Passo 7.1) |
| **A3** | `RECONCILE_SYNC` faz reset completo em vez de tentar `PULL_UPDATES` na mesma época | Fase 7 (Passo 7.2) |
| **A4** | `setCommentsEffect` sobrescreve `mapPos` local; cache de lint sem `activeFile`; código morto | Fase 7 (Passo 7.2) |
| **A5** | `saveCheckpoint` pula fencing SQL se `ownerGeneration === 0`; erro de lease engolido no WS | Fase 7 (Passo 7.3) |
| **A6** | `renewDocumentLease === false` ignorado no heartbeat; `REDIS_FAIL_CLOSED` ignorado no `catch` | Fase 7 (Passo 7.3) |
| **A7** | `evictInactiveDocs` sem lock/sala ativa; `syncSecondaryFileFromRest` gira epoch global sem WS | Fase 7 (Passo 7.3) |
| **A8** | `sessionAffinity: ClientIP` + `replicas: 2` prende coautores em loop `4009` e dessincroniza REST | Fase 7 (Passo 7.4) |
| **A9** | `PERSISTENCE_ACK` no-op na UI; status não reflete os 3 estados uniformemente | Fase 7 (Passo 7.4) |
| **H1** | Autosave de 3s/15s/50 ops cria `DocumentSnapshot` a cada pausa e infla JSONB | Fase 8 (Passo 8.1) |
| **H2** | Botão *"Salvar Versão"* retorna `null` quando `pendingOps === 0` e não suporta rótulo | Fase 8 (Passo 8.1, 8.2) |
| **H3** | Duplicação de snapshot na lista entre resposta REST e broadcast WS `SNAPSHOT_SAVED` | Fase 8 (Passo 8.2) |
| **H4** | Ausência de rótulos de versão (*Labels*), filtro *Todas \| Nomeadas* e corte `take: 30` em marcos | Fase 8 (Passo 8.1, 8.2) |
| **H5** | Duplo `ws-ticket`/WS no mount e corrida em `isFirstClientInRoom` incrementando `ownerGeneration` 2x | Fase 8 (Passo 8.1, 8.2) |
| **SOLID** | Violação de SRP/DIP, `architecture-standards.md` e `fastify-zod-routes.md` | Fase 6 (Passo 6.1, 6.2, 6.3) |
| **Tipagem** | `strict: true` ausente no frontend, `JSON.parse` `any`, `changes: unknown`, casts | Fase 1 (Passo 1.1, 1.2, 1.3) |
