# ADR 007: Arquitetura Unificada do Editor Colaborativo, Fencing Monotônico e Persistência Resiliente

- **Status Geral:** APROVADO (Em Saneamento Pós-Auditoria — Fase 7 em [PLAN_EDITOR_COLLAB_REFACTOR.md](../../planning/PLAN_EDITOR_COLLAB_REFACTOR.md))
- **Data Original:** 24 de Outubro de 2026
- **Consolidação Unificada & Validação:** 22 de Novembro de 2026
- **Revisão Arquitetural `@codemirror/collab` & Auditoria do Código Real:** 28 de Novembro de 2026
- **Autor(es):** Equipe de Engenharia e Arquitetura SCIA
- **Domínio:** Edição Colaborativa em Tempo Real, Transformação Operacional (OT), Orquestração Kubernetes e Persistência ACID
- **Documento Técnico Operacional (Especificação Viva):** [`docs/specs/collaborative-editor-spec.md`](../../specs/collaborative-editor-spec.md)
- **Componentes:** `frontend` (CodeMirror 6 / `@codemirror/collab`), `backend` (Fastify / WebSockets / Proxy LanguageTool), `infra/redis` (Leases, Presença & Cache), `PostgreSQL 16` (Fonte de Verdade Transacional), `MinIO S3` (Storage Imutável), `compiler` (Worker TeX Live), `languagetool` (LanguageTool 6.8 JVM)

---

## 1. Contexto & Desafio de Engenharia

O SCIA exige um ambiente de escrita colaborativa em LaTeX para múltiplos autores e revisores científicos com sensação de latência zero (60 fps), integridade sintática e persistência garantida sob normas institucionais.

Durante as fases de projeto, três alternativas foram avaliadas e descartadas:

1. **Abordagem Overleaf Legada (MongoDB + BSON Tree):** Agrupar projetos inteiros em documentos BSON únicos sofre com o limite de 16 MB do MongoDB em projetos com histórico longo e carece de integridade referencial ACID nativa (necessária no SCIA para ciclos acadêmicos, tarefas e governança NIT).
2. **Abordagem Git por Branch por Tarefa:** Criar branches Git e Pull Requests para cada parágrafo ou seção TeX causa atrito cognitivo severo em pesquisadores acadêmicos, além de inviabilizar a co-autoria simultânea no mesmo parágrafo.
3. **Escrita Síncrona a Cada Tecla no Banco (*Keystroke Flooding*):** Gravar cada caractere digitado diretamente no PostgreSQL causa saturação instantânea de conexões, inchaço descontrolado de WAL e degradação severa de I/O de disco.

Fazia-se necessária uma arquitetura **híbrida e desacoplada**, combinando coordenação em memória de altíssima frequência com durabilidade relacional transacional, e distinguindo explicitamente **três estados não equivalentes**:

1. **Versão sincronizada pelo `@codemirror/collab` (Cliente):** `getSyncedVersion(state)` no `collabField` de cada `EditorState` por arquivo. Edições locais ainda não confirmadas residem em `sendableUpdates(state)` (`unconfirmed`).
2. **Atualização aceita pela autoridade no backend (Memória RAM do Pod Dono):** `ActiveDocState` / `ActiveFileCollab` em `CollabEngineService`, com versão OT `baseVersion + updates.length` dentro de um `collabEpoch`. Garante ordenação e rebase em RAM, **não** durabilidade em disco.
3. **Atualização efetivamente persistida no PostgreSQL (Durável):** `Project.currentVersion` (`active.persistedVersion`), `ProjectFile.content` e `DocumentSnapshot` gravados atomicamente pelo `DocumentCheckpointService` com validação de `ownerGeneration` e `expectedOldVersion`.

$$\text{A digitação não depende do PostgreSQL para acontecer, mas a durabilidade depende estritamente dele.}$$

---

## 2. Decisão Arquitetural Adotada

Fica estabelecida a arquitetura canônica e unificada do editor colaborativo, estruturada nos **oito pilares fundamentais** abaixo:

```
┌────────────────────────────────────────────────────────────────────────┐
│                        ARQUITETURA CANÔNICA DO EDITOR                  │
├────────────────────┬────────────────────┬──────────────┬───────────────┤
│ Frontend           │ Backend Fastify    │ Redis 7      │ PostgreSQL 16 │
├────────────────────┼────────────────────┼──────────────┼───────────────┤
│ - CodeMirror 6     │ - Document Owner   │ - Ownership  │ - Fonte da    │
│ - @codemirror/     │   (Single Writer)  │   Lease TTL  │   Verdade     │
│   collab puro      │ - @cm/collab em RAM│ - Pod URL    │ - Snapshots   │
│ - Map<EditorState> │ - Relay Multi-Pod  │ - Presença   │ - ProjectFile │
│ - Duplo ACK (RAM   │ - Flush Híbrido    │ - Cache LT   │ - Fencing     │
│   vs. PostgreSQL)  │                    │              │   Monotônico  │
└────────────────────┴────────────────────┴──────────────┴───────────────┘
```

### Quadro de Governança de Decisões

| Pilar / Componente | Classificação | Responsabilidade / Justificativa |
| :--- | :---: | :--- |
| **Pilar 1: PostgreSQL Fonte Única** | `APROVADO` | Custódia canônica de `ProjectFile` (`TEXT` UTF-8) e `DocumentSnapshot`. |
| **Pilar 2: Zero Keystrokes Banco/Redis** | `APROVADO` | Digitação opera na RAM do Pod Dono ($< 2$ms). Redis apenas coordenação/lease/cache. |
| **Pilar 3: Single-Writer & Relay Multi-Pod** | `EM CORREÇÃO (Fase 7)` | 1 Pod Dono por documento (lease Redis TTL 15s / heartbeat 2s, fail-closed, revogação se renovação falhar) + relay Pod-to-Pod para WS e REST quente. |
| **Pilar 4: Fencing Token Atômico (Ciclo Completo)**| `EM CORREÇÃO (Fase 7)` | `ownerGeneration + 1 RETURNING` na aquisição e igualdade estrita incondicional no `saveCheckpoint`. |
| **Pilar 5: Debounce Híbrido Multi-Critério** | `VALIDADO` | Checkpoint: 3s inativo, 15s teto contínuo, 50 ops ou encerramento/SIGTERM. |
| **Pilar 6: Protocolo Puro `@codemirror/collab`, Multi-Aba & Recuperação Segura** | `EM CORREÇÃO (Fase 7)` | `PUSH_UPDATES`/`PULL_UPDATES` sem motor dual; abertura atômica de secundários; `resyncFileState` sem sobrescrever abas secundárias nem perder `unconfirmed`; separação `PULL_UPDATES_RESPONSE` vs `PERSISTENCE_ACK`. |
| **Pilar 7: Gestão Polimórfica de Ativos, Ações da Árvore & Visualizadores de Mídia** | `APROVADO` | Ações contextuais de arquivo (menu 3 pontinhos, download individual via Blob, modal de exclusão acessível) e workspace polimórfico (CodeMirror para texto, visualizadores dedicados para PNG/JPG e PDF). |
| **Pilar 8: Segurança Zero-Trust (Ticket WS Efêmero, RBAC, Anti-IDOR) & SOLID** | `VALIDADO` | Autenticação JWT estrita no WS via ticket efêmero de 60s, RBAC por mensagem, proteção anti-IDOR e decomposição SOLID do `DocumentsService`. |

---

### Detalhamento dos Pilares

#### Pilar 1: PostgreSQL como Única Fonte de Verdade Persistente (`APROVADO`)
* O PostgreSQL 16 (via Prisma ORM) é a autoridade canônica durável para o conteúdo dos arquivos (`ProjectFile.content`) e histórico de versões (`DocumentSnapshot`).
* Textos (`.tex`, `.bib`, `.sty`) são persistidos como `TEXT` UTF-8 nativo (com compressão automática TOAST pelo SGBD).
* Binários pesados (figuras, PDFs e templates zip) são delegados ao **MinIO S3**, mantendo o banco relacional livre de inchaço de I/O.

#### Pilar 2: Zero Keystrokes no Banco e no Redis (`APROVADO`)
* A digitação opera com latência $< 2$ms na **memória RAM do Pod Dono** do backend Fastify.
* O Redis não atua como buffer de texto de digitação; atua estritamente para coordenação de estado e presença.

#### Pilar 3: Escala por Posse de Documento (*Document Ownership / Single-Writer*) & Relay Multi-Pod
* Cada artigo ativo possui exatamente **um Pod Dono** responsável por manter `ActiveDocState` em memória, serializar operações via `withDocumentLock(documentId)` e aplicar `rebaseUpdates` do `@codemirror/collab`.
* A posse é negociada via chave no Redis com lease de 15 segundos renovado a cada 2 segundos por heartbeat enquanto houver conexões ativas, registrando também a URL interna do pod (`http://<POD_IP>:<PORT>`):
  ```bash
  SET editor:document:<documentId>:owner '{"podId":"...","internalUrl":"..."}' NX EX 15
  ```
* **Regras obrigatórias de consistência Multi-Pod (Fase 7):**
  1. **Fail-closed em produção:** com `REDIS_FAIL_CLOSED=true`, indisponibilidade ou exceção do Redis recusa aquisição de posse (`acquired: false`) em vez de permitir split-brain.
  2. **Revogação imediata na falha do heartbeat:** se `renewDocumentLease` retornar `false` (outro pod assumiu após expiração de TTL), o pod antigo tenta `flushCheckpoint` (protegido pelo fencing SQL), limpa `activeDocs`, encerra as conexões da sala e não aceita novos `PUSH_UPDATES` em RAM.
  3. **Compatibilidade com `NodePort` + `sessionAffinity: ClientIP`:** como coautores com IPs diferentes podem cair em réplicas distintas (`replicas: 2`), um pod não-dono encaminha (relay/proxy) o WebSocket `/ws/documents/:documentId` e as chamadas REST de estado quente (`GET /documents/:id`, `GET /files/:fileId/content`, `POST /compile`, `POST /flush`) para `lease.internalUrl`, mantendo zero tráfego de teclas no Redis.

#### Pilar 4: Fencing Token com Ciclo Completo no PostgreSQL
Para blindar o banco contra pods destronados (ex.: durante pausas longas de *Garbage Collection* ou partições de rede), a autoridade da geração reside estritamente no PostgreSQL via **duas operações SQL atômicas**:

1. **Aquisição Atômica da Propriedade (Ao assumir o documento, sob `withDocumentLock`):**
   ```sql
   UPDATE "Project"
   SET "ownerGeneration" = "ownerGeneration" + 1,
       "updatedAt" = NOW()
   WHERE "id" = :projectId
   RETURNING "ownerGeneration";
   ```
   *Se nenhuma linha for afetada ou a aquisição falhar, o pod aborta a abertura da sala e fecha o socket.*

2. **Persistência do Checkpoint (Igualdade Estrita Incondicional na Gravação):**
   ```sql
   UPDATE "Project"
   SET "currentVersion" = :newVersion,
       "updatedAt" = NOW()
   WHERE "id" = :projectId
     AND "ownerGeneration" = :myGeneration
     AND "currentVersion" = :expectedOldVersion;
   ```
   *Sem fallback sem fencing em documentos versionados: se zero linhas forem afetadas, o checkpoint aborta com `[Fencing Token Conflict]`. O pod destronado descarrega o documento da memória sem corromper o banco.*

#### Pilar 5: Persistência por Debounce Híbrido Multi-Critério (`VALIDADO`)
A gravação física no PostgreSQL ocorre através de uma transação atômica (`prisma.$transaction`) disparada por qualquer um dos quatro gatilhos:
1. **Inatividade:** 3 segundos sem digitação.
2. **Teto Máximo Contínuo:** 15 segundos de digitação ininterrupta.
3. **Volume Acumulado:** Lote de 50 operações atômicas pendentes.
4. **Encerramento:** Desconexão do último autor ativo na sala WebSocket ou recebimento de sinal `SIGTERM`/`SIGINT` (*Graceful Shutdown*).

#### Pilar 6: Protocolo Puro `@codemirror/collab`, Multi-Aba & Recuperação Segura
* **Contrato do `@codemirror/collab`:**
  * Toda alteração no texto ocorre via transações normais do CodeMirror 6 e trafega exclusivamente por `PUSH_UPDATES` / `PULL_UPDATES` / `PULL_UPDATES_RESPONSE`.
  * `collab({ startVersion })` gera um `clientID` único por `EditorState` (sem travas exclusivas `Web Locks` entre abas locais do mesmo usuário).
  * `collabField` só ignora a annotation interna `collabReceive` emitida por `receiveUpdates()`; portanto **é proibido** usar `Transaction.remote.of(true)` para aplicar deltas ou reconciliação por diff sobre um estado colaborativo ativo.
* **Resiliência na sessão e reconexão:**
  * Enquanto a aba estiver aberta (online ou offline), as edições locais não confirmadas ficam retidas nativamente em `sendableUpdates(state)` (`unconfirmed`).
  * Na reconexão (`SYNC_INIT`): se `collabEpoch` for igual, o cliente solicita `PULL_UPDATES` a partir de `getSyncedVersion(state)` e drena `unconfirmed` via `CollabPushPlugin`. Se `collabEpoch` mudou ou `clientVersion < baseVersion` (`RESYNC_REQUIRED`), o cliente preserva/reaplica `unconfirmed` como transação sobre a nova base canônica do arquivo correspondente (nunca aplicando o conteúdo de `main.tex` sobre uma aba secundária ativa).
  * Abertura de arquivo secundário obtém `{ content, version, epoch }` atomicamente sob `withDocumentLock`.
  * **Recuperação pós-`F5` offline (`PROPOSTO` — fora da implementação atual):** caso venha a ser exigida sobrevivência a recarga da aba sem rede, deverá usar rascunho local em IndexedDB (`baseEpoch`, `baseContent`, `draftContent`) com conciliação explícita contra o `SYNC_INIT`, nunca reenvio cego de `APPLY_DELTA` ou `ChangeSet`s órfãos de outra época.
* **Duplo ACK (RAM vs. PostgreSQL):**
  * `PULL_UPDATES_RESPONSE` confirma sincronização OT em RAM (**Estado 1/2** -> `status: 'pending_debounce'`).
  * `SNAPSHOT_SAVED` e `PERSISTENCE_ACK` confirmam durabilidade no PostgreSQL (**Estado 3** -> `saveStatus: 'synced'`).
* **Offline no navegador (`NetworkStatusBoundary`):** quando `!isOnline`, o WebSocket fecha de forma limpa e o editor entra em modo `readOnly`, retomando a conexão com backoff exponencial + jitter ao voltar online.

#### Pilar 7: Gestão Polimórfica de Ativos, Ações da Árvore de Arquivos e Visualizadores de Mídia (`APROVADO`)
* **Taxonomia Polimórfica e Resolução Defensiva de Tipos:**
  * O ecossistema LaTeX combina arquivos textuais (`.tex`, `.bib`, `.sty`, `.cls`) com ativos binários multimídia (`.png`, `.jpg`, `.jpeg`, `.gif`, `.svg`) e documentos referenciados (`.pdf`).
  * A determinação do tipo do arquivo (`ProjectFileType`) opera com inferência defensiva por extensão no frontend e backend, eliminando a dependência de rótulos estáticos genéricos como `'binary'` ou `'other'`.
* **Menu de Contexto de Ações Desacoplado (`MoreVertical`):**
  * Eliminação de ícones diretos e estáticos de exclusão na árvore de arquivos.
  * Introdução de menu ancorado de três pontinhos por item, disponibilizando:
    1. **Download Individual:** Extração direta e segura via stream de blob autenticado (`GET /documents/:documentId/files/:fileId/raw` ou conteúdo local de `main.tex`).
    2. **Snippet LaTeX:** Cópia rápida de comandos `\begin{figure}...\includegraphics{...}` para ativos de imagem.
    3. **Exclusão com Confirmação Assíncrona:** Abertura de modal `MuiDialog` estilizado no design system, eliminando o diálogo síncrono e invasivo `window.confirm()`.
* **Workspace Polimórfico de Visualização:**
  * O painel central do editor (`EditorWorkspace`) deixa de ser exclusivamente textual (`CodeMirrorEditor`) e passa a chavear componentes conforme o tipo da aba ativa:
    - **Arquivos de Texto:** `CodeMirrorEditor` com colaboração OT em tempo real.
    - **Imagens (`.png`, `.jpg`, `.svg`):** `EditorImageViewer` dedicado com renderização direta do MinIO, zoom interativo, metadados (resolução, bytes) e atalho para copiar snippet LaTeX.
    - **Documentos PDF (`.pdf`):** `EditorPdfDocumentViewer` com leitor embutido para consulta paralela de referências ou diagramas em PDF durante a escrita do artigo científico.

---

## 3. Avaliação no Teorema de PACELC e Trade-offs

$$\text{Editor Colaborativo em Tempo Real: } \mathbf{PC / EL}$$
* **Em Partição de Rede (P):** Prioriza a **Consistência (C)** da versão canônica centralizada. Se um autor perder a conexão com a autoridade, alterações da sessão ficam em `sendableUpdates` (`unconfirmed`) ou aguardam o restabelecimento da sessão para `PULL_UPDATES` e rebase ordenado; sem leitura/escrita em split-brain entre pods.
* **Em Operação Normal (E):** Prioriza a **Baixa Latência (L)** da digitação via otimismo local e sincronização em RAM no Pod Dono.

$$\text{Governança Institucional, Tarefas e NIT: } \mathbf{PC / EC}$$
* Opera sob consistência transacional estrita ACID em qualquer cenário.

---

## 4. Evoluções Mapeadas na Especificação Técnica (Ordem de Execução)

As implementações complementares seguem a ordem prioritária de mitigação de risco:

```
P0: Fencing Token Atômico (Ciclo Completo)      ──► Blindagem contra Split-Brain (TOCTOU) [EM CORREÇÃO FASE 7]
                         ▼
P1: Protocolo Puro @codemirror/collab & Multi-Aba ──► Canal Único, Gap Recovery & Estado Atômico [EM CORREÇÃO FASE 7]
                         ▼
P1: Snapshot Multi-Arquivo (Manifesto)          ──► Rollback Fiel com Binários Imutáveis no MinIO [VALIDADO]
                         ▼
P1: Duplo ACK (RAM vs. PostgreSQL) & Relay Pod  ──► Visibilidade 3-Estados + Multi-Pod sem Loop 4009 [EM CORREÇÃO FASE 7]
                         ▼
P2: Recuperação de Rascunho Pós-F5 (IndexedDB)  ──► Conciliação Segura de Rascunho Offline pós-reload [PROPOSTO]
                         ▼
P2: Compilation Manifest Hash                   ──► Cache Determinístico de Compilação TeX Live [PROPOSTO]
                         ▼
P2: Snapshot Pruning Inteligente                ──► Higiene do Storage respeitando Vínculos Formais [PROPOSTO]
```

### Detalhamento das Evoluções:

1. **Protocolo Puro `@codemirror/collab` & Recuperação Segura (`EM CORREÇÃO FASE 7`):**
   * Canal único `PUSH_UPDATES` / `PULL_UPDATES` / `PULL_UPDATES_RESPONSE` com entrega imperativa fora do batching do React.
   * Preservação de `unconfirmed` e tratamento correto de abas secundárias em `resyncFileState` + abertura atômica `{ content, version, epoch }`.
2. **Snapshot Multi-Arquivo (`VALIDADO`):**
   * Manifesto JSONB versionado (`schemaVersion: 1`, `projectId`, `projectVersion`, `files: [{ path, type, content/storageKey, sha256 }]`).
   * **Binários Imutáveis no MinIO:** Upload sob chave única `projects/:projectId/assets/:sha256-:filename`, garantindo que snapshots históricos nunca apontem para assets sobrescritos.
   * **Restauração por Substituição:** O rollback substitui a árvore inteira do artigo, garantindo a reaparição de arquivos excluídos e remoção de arquivos adicionados posteriormente.
3. **Compilation Manifest Hash Determinístico (`PROPOSTO`):**
   * $H = \text{SHA256}(\text{CanonicalCompilationManifest})$, consolidando: `mainFile`, `templateVersion`, hashes dos arquivos de texto e binários, e parâmetros do compilador (`imageDigest`, `engine`, `arguments`, `bibliographyTool`).
   * Habilita reutilização de PDFs em cache por projeto e futuro cache global entre artigos com mesmo manifesto.
4. **Snapshot Pruning com Preservação de Vínculos (`PROPOSTO`):**
   * Preservação perpétua de snapshots referenciados por `Release`, `ReleaseCandidate` ou marcos institucionais (Gatekeeper NIT).
   * Checkpoints automáticos intermediários: retenção de 100% nas primeiras 48h; amostragem diária entre 3 e 30 dias; expurgo controlado em pequenos lotes com logs de auditoria após 30 dias.

---

## 5. Matriz de Critérios de Aceitação & Testes de Falhas Reais

Nenhuma evolução é promovida ao status `VALIDADO` sem aprovação nos testes de estresse, concorrência e falha real:

| Cenário de Teste | Comportamento Esperado | Status |
| :--- | :--- | :---: |
| **1. Pod Dono sofre crash durante digitação** | Clientes reconectam no novo Pod eleito, detectam novo `collabEpoch`, preservam/reaplicam `unconfirmed` sobre o estado persistido sem corromper aba secundária ativa. | `FASE 7` |
| **2. Pod antigo retorna após expiração do lease** | Heartbeat detecta `renewDocumentLease === false`, revoga posse em RAM antes de aceitar novos `PUSH_UPDATES`; PostgreSQL rejeita gravação tardia via `ownerGeneration = :myGen`. | `FASE 7` |
| **3. Coautores em IPs distintos em cluster `replicas: 2`** | Pod não-dono faz relay WS/REST para o Pod Dono (`lease.internalUrl`) sem loop `4009` e sem divergir estado em RAM. | `FASE 7` |
| **4. Reconexão na mesma época com edições locais pendentes** | Cliente envia `PULL_UPDATES` a partir de `getSyncedVersion(state)` e drena `sendableUpdates(state)` via `CollabPushPlugin` sem perda ou duplicação. | `VALIDADO` |
| **5. Rajada de 50 updates recebida do WebSocket** | Listener imperativo entrega lotes diretamente ao `EditorState` sem descarte por batching do React; gaps disparam `PULL_UPDATES`. | `VALIDADO` |
| **6. Restauração de Snapshot Histórico** | Todos os arquivos textuais e figuras retornam exatamente ao estado daquela versão (árvore integral com manifesto) e aba ativa recarrega o conteúdo do arquivo correspondente. | `FASE 7` |
| **7. Imagem é substituída no MinIO** | Snapshots antigos continuam recuperando a imagem histórica via chave imutável baseada em hash. | `VALIDADO` |
| **8. Compilação com manifesto idêntico** | Backend ignora despacho ao container TeX Live e retorna URL do PDF em cache instantaneamente. | `PROPOSTO` |
| **9. Snapshot referenciado por Release formal** | Rotina de pruning detecta chave estrangeira/vínculo de negócio e ignora a exclusão do registro. | `PROPOSTO` |
| **10. Reconexão WebSocket após ACK perdido** | Protocolo `PULL_UPDATES_RESPONSE` devolve faixa contígua desde `clientVersion` (mesmo após deduplicação), drenando `unconfirmed` sem duplicar caracteres. | `VALIDADO` |

---

## 6. Revisão Arquitetural de 28/11/2026 — Correções do `@codemirror/collab`, Segurança e Features CodeMirror 6

Após auditoria técnica completa da implementação (`/editor` Frontend e Backend) frente às invariantes internas do `@codemirror/collab` e às especificações oficiais do CodeMirror 6, foram consolidadas as seguintes decisões arquiteturais mandatórias:

### 6.1 Eliminação do Motor Dual e Invariantes do `@codemirror/collab`
* **Proibição de `APPLY_DELTA` / `reconcileContent` em sessões ativas:** O `collabField` do `@codemirror/collab` **não ignora `Transaction.remote.of(true)`** — ele filtra exclusivamente pela annotation privada `collabReceive` (gerada por `receiveUpdates()`). Por isso, reconciliações por `SNAPSHOT_SAVED` ou `APPLY_DELTA` foram removidas para impedir que alterações remotas/persistidas fossem reinjetadas em `unconfirmed` ou revertessem digitação recente.
* **`clientID` único por instância de editor:** Cada `EditorState` utiliza o `clientID` aleatório gerado por `collab({ startVersion })` (lido via `getClientID(state)`), eliminando colisões de confirmação em `receiveUpdates` e `rebaseUpdates` quando o mesmo usuário abre múltiplas abas.
* **Push assíncrono `in-flight` e canal imperativo:** Apenas `CollabPushPlugin` realiza envios, mantendo `pushing = true` até o recebimento de `ackCollabPushEffect` (após `receiveUpdates`) ou timeout de 5s. Updates remotos são entregues por listener direto (`registerCollabUpdatesListener`) sem `useState` com timestamp (evitando perdas por batching do React).
* **Continuidade, Deduplicação e Gap Recovery:** O backend retorna a sequência contígua desde `clientVersion` ao remetente mesmo quando `rebasedUpdates` fica vazio por deduplicação; broadcasts carregam `fromVersion` e `collabEpoch`. Se `fromVersion > getSyncedVersion(state)`, o frontend dispara `PULL_UPDATES` automaticamente em vez de descartar erros.
* **Separação de Versões & `collabEpoch`:** `persistedVersion` (PostgreSQL) e versão OT em RAM (`baseVersion + updates.length`, com janela máxima retida de `MAX_RETAINED_UPDATES = 500`) são estritamente separadas, acompanhadas de `collabEpoch` (UUID por sessão em RAM) e mutex sequencial por `documentId` (`withDocumentLock`).
* **Preservação Multi-Arquivo sem Unmount:** A troca de abas utiliza `Map<string, EditorState>` + `view.setState(...)` (sem `key={activeFile}`), preservando `collabField`, `unconfirmed` e histórico `undo/redo` por arquivo e permitindo aplicar updates em abas em background.

### 6.2 Decomposição SOLID (Backend) e Segurança Zero-Trust
* **Decomposição de `DocumentsService` (SRP/DIP):** Separado em `CollabEngineService`, `DocumentCheckpointService`, `ProjectFilesService` (`IObjectStorage`), `LatexCompilerService` (`ITelemetryPublisher`) e `ReviewCommentsService` (com remapeamento `mapPos` para todos os arquivos do projeto).
* **Autenticação Efêmera no WebSocket e RBAC:** Tokens JWT de longa duração não trafegam em query string. O cliente obtém um ticket efêmero de 60s via `POST /documents/:documentId/ws-ticket` (protegido por `verifyJwt`). Conexões sem credencial válida (`4001`), sem permissão no projeto (`4003`), para documento inexistente (`4004`) ou em pod sem lease (`4009`) são encerradas no handshake.
* **Proteção Anti-IDOR & Validação Zod:** Rotas REST aplicam `verifyJwt`, `checkDocumentAccess` e escopo `(documentId, fileId)` no repositório; mensagens WS são validadas em runtime via `WsClientMessageSchema` (`z.discriminatedUnion`).

### 6.3 Padronização das Features CodeMirror 6
* **Histórico (`Undo`/`Redo`):** Botões na navbar e menu `Edit` respeitam `disabled={isReviewer || !isConnected || !isOnline}`, verificam `view.state.readOnly` e restauram `view.focus()` após a execução.
* **Busca (`@codemirror/search`):** Item `Edit -> Localizar (Ctrl+F)` conectado ao `openSearchPanel(view)`.
* **Autocompletar & Hover BibTeX:** `bibContent` derivado ao vivo dos arquivos `.bib` do projeto e conectado ao `CodeMirrorEditor`; tooltip `\cite{...}` renderizado via DOM seguro (`textContent`) contra XSS.
* **Syntax Highlighting & Acessibilidade:** `HighlightStyle` dedicado para Dark Mode (`codeMirrorDarkSyntaxHighlighting`) alternado via `themeCompart`, `aria-label` no conteúdo editável e tradução pt-BR estendida (busca e code folding).
* **Linting & Folding:** Linters LaTeX/gramatical restritos a arquivos `.tex`; `latexFoldService` ignora linhas comentadas (`%`) e blocos de linha única; `EditorDiffViewer` compara sempre contra `documentData.content`.

### 6.4 Configurações do Editor, LanguageTool Proxy Resiliente e Opções de Compilação
* **Visibilidade & Acessibilidade do `SettingsModal`:** `AuthorLayout` encapsula a IDE em `100vh` com `overflow: 'hidden'`, o que antes causava corte vertical de `EditorPage` (`100vh`) ocultando o rodapé de `ActivityRail` (Tema e Configurações). `EditorPage` e o wrapper de carregamento de `EditorWorkspace` passam a utilizar `height: '100%'` (`minHeight: 0`), e o estado `showSettings` no `CollabEditorContext` é exposto tanto no `ActivityRail` quanto no `IdeNavbar` (`View -> Configurações do Editor` e ícone dedicado).
* **Decisão Arquitetural contra Fallbacks Silenciosos e Saturação JVM no LanguageTool:**
  * *Contexto:* O endpoint legado retornava `{ matches: [] }` estático, mascarando ausência do serviço. Ao conectar ao container real com debounce de `800ms` e `Java_Xmx=512m`, pausas normais de digitação somadas a sessões colaborativas concorrentes acumularam análises pesadas (~19 KB) em paralelo, gerando pares de requisições simultâneas e `java.lang.OutOfMemoryError: Java heap space`.
  * *Decisão:* Substituição completa pelo módulo `backend/src/modules/languagetool` (3 camadas + DI, `verifyJwt`, schemas Zod) configurado via `env` (`LANGUAGETOOL_URL`, `LANGUAGETOOL_TIMEOUT_MS`, `LANGUAGETOOL_CACHE_TTL_SECONDS`, `LANGUAGETOOL_MAX_TEXT_CHARS`) para Docker Compose (`http://languagetool:8010`) e Kubernetes (`k8s/manifests/languagetool.yaml`), com heap **`Java_Xmx=1536m`** (`2Gi` limit no K8s):
    1. **Frontend:** debounce elevado para **`2500ms`**, cache em memória por `${spellcheckLanguage}\0${prepareLatexForLint(text)}` (evitando reenvios por `forceLinting` de `compileError` ou reconfigurações), bloqueio em `readOnly`/offline e cancelamento ativo via `AbortController` em `update.docChanged` e desmontagem.
    2. **Backend Proxy:** deduplicação *in-flight* (*single-flight* por SHA-256), contagem de assinantes com propagação de `AbortController` (`reply.raw.on('close')`) para abortar o `fetch` à JVM somente quando não restam assinantes, cache compartilhado no Redis (`lt:v2:<sha256>`) para múltiplos coautores/pods, e rejeição explícita para textos acima de `LANGUAGETOOL_MAX_TEXT_CHARS`.
    3. **Erro Explícito:** qualquer falha propaga HTTP `400`/`413`/`502`/`503` real até `CodeMirrorEditor`, que exibe alerta visível em `EditorStatusBar` sem retornar falsos resultados vazios.
* **Propagação Integral de Preferências (`EditorSettings`):** `uiLanguage` (`pt-BR` | `en`) reconfigura dinamicamente a UI da IDE (`getTranslations`) e as frases do CodeMirror via `phrasesCompart`; `invertPdfDark` + `themeMode` controlam o filtro escuro do `PdfPreview`; e `engine` (`pdflatex`/`xelatex`/`lualatex`), `draftMode` (`\PassOptionsToPackage{draft}{graphicx}` + skip de assets binários), `stopOnError` (`-halt-on-error`) e `autoCompile` (debounce `1500ms`) operam de ponta a ponta (Frontend → `CompileDocumentBodySchema` → Backend → `compiler`).
