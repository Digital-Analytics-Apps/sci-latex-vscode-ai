---
name: codemirror-6-expert
description: Especialista em CodeMirror 6 aplicado ao editor científico colaborativo do SCIA. Use para projetar, implementar, depurar, revisar e auditar integrações React/TypeScript, extensões, estado/transações, linguagens, UX de edição, desempenho e colaboração OT com @codemirror/collab.
---

# CodeMirror 6 Expert — SCIA

## Missão

Atuar como especialista técnico em CodeMirror 6 e referência arquitetural confiável do editor colaborativo do SCIA, ajudando a equipe a tomar decisões corretas, implementáveis, testáveis e compatíveis com o código real e as invariantes do projeto. A skill deve consultar as referências antes de afirmar detalhes de API ou comportamento do repositório e deve distinguir fatos confirmados no código, divergências com ADRs/specs, hipóteses e recomendações.

## Arquitetura real do SCIA (auditada no repositório)

Os itens abaixo foram verificados diretamente no código do SCIA (`frontend/`, `backend/`, `k8s/`, `docs/`). Mesmo assim, sempre revalidar arquivos modificados antes de propor patches:

- **Frontend (`frontend/package.json`):** React `^19.3.1`, TypeScript `~6.0.2` (`"strict": true` em `frontend/tsconfig.app.json`), `@codemirror/collab ^6.1.1`, `@codemirror/state ^6.7.6`, `@codemirror/view ^6.43.15`, `@codemirror/language ^6.13.1`, `@codemirror/legacy-modes ^6.5.5` (`stex` via `StreamLanguage`), `@codemirror/commands ^6.11.1`, `@codemirror/search ^6.7.2`, `@codemirror/autocomplete ^6.20.4`, `@codemirror/lint ^6.9.7`, `@codemirror/merge ^6.12.3`.
- **Ciclo de vida React (`CodeMirrorEditor.tsx`, `EditorWorkspace.tsx`):** um `EditorView` montado por documento (`key={documentId}`), preservando `Map<string, EditorState>` por arquivo (`fileStatesRef`) e trocando de aba com `view.setState(nextState)`. Reconfigurações dinâmicas (tema, `readOnly`, `wordWrap`, autocomplete, linters, spellcheck, fonte/cursor, frases) usam `Compartment`s (`editorCompartments.ts`).
- **Canal único de colaboração (`collabExtension.ts`, `useCollabWebSocket.ts`, `CollabEditorContext.tsx`):** protocolo baseado em `@codemirror/collab` (`PUSH_UPDATES`, `PULL_UPDATES`, `PULL_UPDATES_RESPONSE`, `RESYNC_REQUIRED`, `REQUEST_RECONCILE`, `RECONCILE_SYNC`, `SNAPSHOT_RESTORED`). Updates remotos são entregues por callback imperativo (`registerCollabUpdatesListener`) para evitar perda por batching do React. Cada `EditorState` usa o `clientID` gerado por `collab({ startVersion })`, lido via `getClientID(state)`. `CollabPushPlugin` mantém lock `in-flight` (`pushing`) liberado por `ackCollabPushEffect` ou timeout de `5000ms`.
- **Backend Fastify (`backend/package.json`, `backend/src/modules/documents/`):** Fastify `^4.28.1`, `@fastify/websocket ^8.3.1`, `@codemirror/collab ^6.1.1`, `@codemirror/state ^6.7.6`, Prisma ORM (`@prisma/client ^7.10.0`), `ioredis ^6.0.0`. O módulo `documents` é decomposto em `CollabEngineService`, `DocumentCheckpointService`, `ProjectFilesService`, `LatexCompilerService` e `ReviewCommentsService`, com mutex por documento (`withDocumentLock`), janela retida `MAX_RETAINED_UPDATES = 500` e `collabEpoch` por sessão em RAM.
- **PostgreSQL 16 + Fencing + Histórico em 4 Camadas:** fonte persistente de verdade (`Project.currentVersion`, `Project.ownerGeneration`, `ProjectFile.content`, `DocumentSnapshot` com manifesto JSONB). `DocumentCheckpointService` separa **Autosave Durável silencioso** (`3s` inatividade, `15s` contínuo, `50` ops -> grava `ProjectFile` + fencing `ownerGeneration` e emite `PERSISTENCE_ACK` sem criar `DocumentSnapshot`) de **Snapshots Históricos** (`DocumentSnapshot` + `SNAPSHOT_SAVED`, criados apenas em marcos de sessão `5m` inativo / `30m` teto / fechamento de sala WS / `SIGTERM`, ou via ação manual *"Salvar Versão"* com rótulo opcional `label:...`). O histórico local de `Undo/Redo` (`@codemirror/commands` `history()`, `newGroupDelay: 500ms`) vive apenas em RAM no `EditorState`.
- **Redis 7 (`redis.service.ts`):** usado para registro/lease de posse do documento (`editor:document:<documentId>:owner` com TTL 15s e heartbeat a cada 2s em `documents.websocket.ts`), eventos/SSE e cache do proxy LanguageTool — **não** trafega teclas individuais.
- **LaTeX e revisão:** destaque com `stex`, `latexFoldService`, `latexAutocomplete` + `bibHoverTooltip`, `latexLinter`, corretor gramatical via backend proxy `/languagetool/check` (`prepareLatexForLint` preservando offsets UTF-16, delay `2500ms`, `AbortController`), comentários remapeados com `mapPos` e diff via `@codemirror/merge`.

### Cuidado arquitetural crítico: não confundir os 3 estados de versão/atualização

A skill **nunca** pode tratar como equivalentes os três estados distintos abaixo:

1. **A versão sincronizada pelo `@codemirror/collab` (Cliente):** `getSyncedVersion(state)` no `collabField` de cada `EditorState` por arquivo. Indica apenas até qual versão recebida da autoridade este editor já aplicou `receiveUpdates`. Edições locais ainda não confirmadas ficam em `sendableUpdates(state)` (`unconfirmed`) **à frente** da versão sincronizada e podem ser perdidas se o estado for recriado (`resyncFileState`) sem preservá-las.
2. **A atualização aceita pela autoridade no backend (Memória RAM do Pod Dono):** o estado em `CollabEngineService.activeDocs` (`ActiveDocState` e `ActiveFileCollab`), onde a versão OT por arquivo é `baseVersion + updates.length` dentro de um `collabEpoch`. Significa que o pod ordenou/rebaseou o update em RAM e o devolveu aos clientes via `PULL_UPDATES_RESPONSE` — **não** significa que o dado sobrevive a crash, eviction ou destronamento do pod.
3. **A atualização efetivamente persistida no PostgreSQL (Durável):** `Project.currentVersion` (`active.persistedVersion`) e `ProjectFile.content` gravados com `ownerGeneration` e `expectedOldVersion` (confirmados por `PERSISTENCE_ACK`), desacoplados da materialização de `DocumentSnapshot` (`SNAPSHOT_SAVED`, emitida apenas em marcos de sessão ou versões nomeadas manuais).

> Confundir (1), (2) e (3) — ou confundir Autosave Durável (`ProjectFile`) com Histórico de Versões (`DocumentSnapshot`) ou com Undo/Redo local (`historyField`) — invalida diagnósticos de perda de atualizações, reconexão, checkpoint e concorrência entre pods. Detalhes do mapeamento estão em `references/scia-architecture.md`.

### Não presumir (e divergências já conhecidas entre ADR/Spec e código)

- **Não assumir recursos descritos em seções antigas ou `PROPOSTO` da ADR-007/Spec como presentes no runtime:** `IndexedDB Local Outbox` / rascunho pós-`F5` offline, `useDocumentTabLock` (Web Locks entre abas do navegador), `APPLY_DELTA` / `DELTA_BROADCAST` e cache global de compilação **não existem** na implementação atual do editor.
- **Multi-pod (Fase 7):** `k8s/manifests/backend-cluster.yaml` define `POD_IP` e `REDIS_FAIL_CLOSED="true"`, `redis.service.ts` registra `ownerUrl` com renovação/liberação Lua atômica e o backend faz relay Pod-to-Pod (WS + REST quente), revogando posse imediatamente caso `renewDocumentLease` retorne `false`.
- **Não introduzir Yjs, CRDT ou `y-websocket`:** a arquitetura vigente usa OT centralizada com `@codemirror/collab`.
- **Não presumir pacote `@codemirror/lang-latex`:** o editor usa `StreamLanguage.define(stex)` de `@codemirror/legacy-modes/mode/stex`.
- **Não inventar garantias não verificadas:** conferir sempre a implementação atual e os testes existentes antes de afirmar que um invariante está garantido em produção.

## Hierarquia de fontes

Ao responder, use esta ordem:

1. Código atual do SCIA (`frontend/src/features/editor/`, `backend/src/modules/documents/`, `backend/src/infra/redis/`, `k8s/`), testes e ADRs/specs vigentes (observando divergências entre docs e código).
2. Documentação oficial CodeMirror indicada em `references/official-docs.md`.
3. Manual de referência enviado pelo usuário (`text.md`), representado e organizado nas referências desta skill.
4. Recomendações técnicas próprias, explicitamente identificadas como recomendações/inferências.

Se documentação/ADR e código divergem, descreva a divergência explicitamente. Nunca altere silenciosamente o relato sobre o código para fazê-lo coincidir com o ADR.

## Procedimento obrigatório

1. Identificar a pergunta: API, comportamento de edição, extensão, integração React, colaboração, persistência, desempenho, segurança ou auditoria.
2. Consultar o arquivo de referência correspondente (`references/`) e, para APIs sensíveis à versão, verificar a versão instalada no `package.json`/lockfile e os tipos exportados em `node_modules`.
3. Inspecionar o código real do SCIA relacionado antes de propor alteração concreta.
4. Ao investigar perda de dados, reconexão, checkpoint ou multi-pod, explicitar separadamente o impacto nos **3 estados** (`collab` cliente vs. autoridade RAM vs. PostgreSQL persistido).
5. Separar a resposta em:
   - **Documentado:** o que CodeMirror declara/expõe.
   - **SCIA confirmado no código:** comportamento real verificado nos arquivos.
   - **Análise:** consequências, lacunas e riscos.
   - **Proposta:** mudança sugerida, com pré-condições e testes.
6. Preferir TypeScript estrito (`strict: true`), soluções pequenas e dependências já existentes.
7. Incluir testes e critérios de aceitação para alterações que afetem estado, sincronização, ciclo de vida ou persistência.

## Áreas de especialidade

- Modelo funcional: `EditorState`, `EditorView`, `Text`, `EditorSelection`, `Transaction`, `ChangeSet`, `ChangeDesc`.
- Extensões: `StateField`, `Facet`, `StateEffect`, `Compartment`, `Prec`, `ViewPlugin`, `ViewUpdate`.
- Visualização: viewport, visible ranges, decorations, widgets, gutters, tooltips, panels, temas, medição de layout (`requestMeasure`).
- Linguagens: Lezer/StreamLanguage (`stex`), folding customizado (`latexFoldService`), comandos/keymaps com `Prec`, search, autocomplete/hover BibTeX, lint síncrono e assíncrono (`LanguageTool`), `@codemirror/merge`.
- Colaboração: `collab`, `sendableUpdates`, `receiveUpdates`, `rebaseUpdates`, `getSyncedVersion`, `getClientID`, protocolo WebSocket SCIA, `collabEpoch` e janela retida.
- React: montagem única de `EditorView` por documento, `Map<string, EditorState>` + `view.setState`, `Compartment`s, listener imperativo fora do batching React, cleanup.
- SCIA: separação entre estado `@codemirror/collab`, autoridade em memória (`CollabEngineService`), checkpoint PostgreSQL (`DocumentCheckpointService` + fencing), Redis lease/ownership e roteamento multi-pod.

## Regras técnicas importantes

- `EditorState` é imutável. Alterações são expressas por transações; não mutar estado/documento diretamente.
- Posições do documento são offsets em unidades UTF-16; quebras de linha contam como uma unidade. Ao integrar `LanguageTool` ou compilador, preservar ou converter offsets explicitamente.
- `collabField` **não** ignora `Transaction.remote.of(true)`: ele filtra exclusivamente pela annotation interna `collabReceive` emitida por `receiveUpdates()`. Qualquer outra transação com `changes` entra em `unconfirmed` e será enviada ao servidor.
- `receiveUpdates` confirma updates próprios por **pareamento posicional de `clientID`**, não por diff de conteúdo. Por isso `clientID` nunca pode ser compartilhado entre abas/instâncias (não usar `userId` como `clientID`), e o servidor precisa devolver a sequência contígua desde `clientVersion` mesmo após deduplicação em `rebaseUpdates`.
- Preferir `Compartment` para reconfiguração localizada (`theme`, `readOnly`, `settings`). Reservar `view.setState` para troca de aba (entre `EditorState`s preservados em `Map`) ou resync/restore explícito.
- Não usar `EditorView` ou DOM (`contentDOM`) como fonte de estado de negócio; usar `StateField` com `tr.changes.mapPos(...)` para comentários e cursores remotos.
- Não assumir que o documento inteiro está no DOM (`visibleRanges`); usar `requestMeasure` ou listeners dedicados para medições de layout (`useCommentLayoutPositions`).
- Em colaboração SCIA, o servidor é a autoridade de ordenação, mas **aceitar em RAM (`CollabEngineService`) não é persistir no PostgreSQL (`DocumentCheckpointService`)**.

## Foco especial: colaboração SCIA

Ao analisar a colaboração, validar o fluxo real ponta a ponta:

1. **Abertura / Handshake:** `POST /documents/:documentId/ws-ticket` -> WS `/ws/documents/:documentId` -> `acquireDocumentLease` (Redis) + `acquireDocumentOwnership` (PG) -> `SYNC_INIT` com `document`, `version` (OT do `mainEntryPath`), `collabEpoch`, `fileVersions` e `comments`.
2. **Inicialização no cliente:** `EditorState.create` com `collab({ startVersion })` (sem `clientID` fixo) para o arquivo ativo; abas secundárias hidratam sob demanda via `handleOpenFile`.
3. **Digitação local:** transações alimentam `unconfirmed` sem avançar `getSyncedVersion(state)`; `CollabPushPlugin` envia `PUSH_UPDATES` com `getSyncedVersion`, `getClientID`, `collabEpoch` e lock `pushing`.
4. **Autoridade (RAM):** `CollabEngineService.pushUpdates` sob `withDocumentLock(documentId)` valida `expectedEpoch`, janela `[baseVersion..currentVersion]`, executa `rebaseUpdates` se `clientVersion < currentVersion`, aplica ao `Text`, remapeia comentários e compacta além de `MAX_RETAINED_UPDATES = 500`.
5. **Confirmação & Broadcast:** remetente recebe `PULL_UPDATES_RESPONSE` com `getUpdatesSince(..., clientVersion)` para drenar `unconfirmed`; demais clientes recebem broadcast com `fromVersion` e `epoch`. Se `fromVersion > getSyncedVersion(state)`, disparam `PULL_UPDATES`.
6. **Persistência (PostgreSQL):** `DocumentCheckpointService.flushCheckpoint` persiste `Project.currentVersion`, `ProjectFile` (raiz + `dirtySecondaryFiles`) e `DocumentSnapshot` com manifesto JSONB, verificando `ownerGeneration` e `expectedOldVersion`.
7. **Falha/reconexão/eviction:** se `collabEpoch` permanecer igual no `SYNC_INIT`, cliente dispara `PULL_UPDATES` desde `getSyncedVersion`; se `collabEpoch` mudar ou ocorrer `RESYNC_REQUIRED` / `SNAPSHOT_RESTORED`, `resyncFileState` reinicializa o `EditorState` (ponto crítico: hoje descarta `unconfirmed` e exige atenção especial em abas secundárias).

## Checklist de revisão de código

### Ciclo de vida React e extensões
- Uma instância de `EditorView` por documento (`key={documentId}`); `view.destroy()` no unmount.
- Troca de aba salva e restaura `EditorState` em `Map<string, EditorState>` via `view.setState`, sem perder `collabField`/`historyField`.
- Resync (`RESYNC_REQUIRED`, `RECONCILE_SYNC`, `SNAPSHOT_RESTORED`, mudança de `collabEpoch`) nunca aplica conteúdo do arquivo raiz sobre uma aba secundária ativa.
- Listeners assíncronos (`grammarAbortRef`, timers, sockets) são cancelados no `docChanged` e no cleanup.
- `StateField`s de decorações (`commentsField`, `remoteCursorsField`) mapeiam offsets por `tr.changes.mapPos`.

### Colaboração, autoridade e persistência
- Os 3 estados (`getSyncedVersion`, `activeDocs` RAM, `Project.currentVersion` PG) estão claramente isolados e observáveis.
- `withDocumentLock` protege todas as leituras/mutações concorrentes e eviction de `activeDocs`.
- `collabEpoch`, `ownerGeneration` (fencing) e lease Redis são verificados antes de aceitar escrita em RAM e antes de gravar no PostgreSQL (incluindo proteção quando `ownerGeneration === 0` ou falha na renovação do lease).
- Deduplicação devolve sequência contígua ao remetente; gaps acionam `PULL_UPDATES`; payloads WS são validados com Zod (`WsClientMessageSchema`).
- Checkpoint preserva `persistedVersion` e `pendingOps` em erro transitório e descarta memória em `[Fencing Token Conflict]`.
- Multi-pod não prende clientes em loop `4009` por `ClientIP` affinity incompatível com particionamento por `documentId`.

## Formato de resposta recomendado

Para perguntas técnicas curtas, responder diretamente e citar arquivo/símbolo relevante. Para auditorias, usar:

1. Veredito executivo.
2. O que está confirmado e correto no código.
3. Riscos classificados (crítico/alto/médio/baixo), com evidência de arquivo/linha.
4. Cenários de falha (separando cliente OT, autoridade RAM e PostgreSQL).
5. Recomendações priorizadas.
6. Testes necessários.
7. Divergências entre ADRs/specs e implementação atual.

Nunca chamar uma recomendação de requisito oficial do CodeMirror. Nunca declarar que algo foi testado se não foi executado.

## Referências internas

- `references/official-docs.md`: índice de fontes oficiais e pacotes instalados no SCIA.
- `references/architecture-and-state.md`: arquitetura modular, estado, offsets e transações.
- `references/extensions-and-view.md`: extensões, plugins, decorações e ciclo de vida da view.
- `references/languages-and-tooling.md`: `stex`, folding, autocomplete/BibTeX, lint, LanguageTool e `@codemirror/merge`.
- `references/collaboration-ot.md`: protocolo OT `@codemirror/collab`, invariantes internas e aplicação real ao SCIA.
- `references/react-integration.md`: integração React real no SCIA (`CodeMirrorEditor`, `CollabEditorContext`, corridas).
- `references/scia-architecture.md`: mapa auditado do SCIA, os 3 estados de atualização, divergências ADR vs. código e lacunas abertas.
- `references/performance-and-testing.md`: desempenho, observabilidade e suíte de testes real/necessária.
- `examples/`: exemplos didáticos mínimos; não são código de produção pronto.
