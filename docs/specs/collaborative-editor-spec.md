# 📝 Especificação Técnica: Editor Colaborativo LaTeX & Persistência em Tempo Real

- **Documento:** `collaborative-editor-spec.md`
- **Referência Arquitetural:** [ADR-007: Arquitetura Unificada do Editor Colaborativo](../../architecture/adrs/adr-007-collaborative-editor-architecture-scaling.md)
- **Planejamento Ativo:** [PLAN_EDITOR_COLLAB_REFACTOR.md](../../planning/PLAN_EDITOR_COLLAB_REFACTOR.md) (Fases 1–8)
- **Status Geral:** APROVADO & VALIDADO (Atualizado em 29/11/2026 — Modelo de Histórico em 4 Camadas)
- **Público-Alvo:** Engenheiros Backend, Frontend, Arquitetos de Software e Agentes Autônomos de Implementação
- **Stack Tecnológica:**
  - Frontend: React 19 + TypeScript Estrito (`strict: true`) + CodeMirror 6 (`@codemirror/collab ^6.1.1`)
  - Backend: Node.js 22 LTS + Fastify + `@fastify/websocket` + `@codemirror/collab ^6.1.1` / `@codemirror/state ^6.7.6`
  - Coordenação: Redis 7 (Leases de Dono com TTL + `internalUrl` do Pod, Presença e Cache LanguageTool)
  - Banco de Dados: PostgreSQL 16 Alpine via Prisma ORM v7 com `@prisma/adapter-pg`
  - Armazenamento de Objetos: MinIO S3 (Assets imutáveis e PDFs compilados)
  - Compilador: Microserviço TeX Live Worker isolado (`pdflatex` / `xelatex` / `lualatex`)
  - Corretor Ortográfico/Gramatical: LanguageTool 6.8 JVM Proxy via Fastify (`POST /api/v1/languagetool/check`)

---

## 📑 Sumário

1. [Princípios Arquiteturais, Separação dos 3 Estados & Governança](#1-princípios-arquiteturais-separação-dos-3-estados--governança)
2. [Modelo de Dados Relacional (`schema.prisma`)](#2-modelo-de-dados-relacional-schemaprisma)
3. [Protocolo WebSocket & Contratos de Comunicação](#3-protocolo-websocket--contratos-de-comunicação)
4. [Coordenação Distribuída, Relay Multi-Pod & Ciclo Completo de Fencing Token](#4-coordenação-distribuída-relay-multi-pod--ciclo-completo-de-fencing-token)
5. [Contratos de Implementação Backend (`documents.repository.ts`)](#5-contratos-de-implementação-backend-documentsrepositoryts)
6. [Ciclo de Vida Frontend (`@codemirror/collab`, Multi-Aba, Reconexão & Rede)](#6-ciclo-de-vida-frontend-codemirrorcollab-multi-aba-reconexão--rede)
7. [Snapshot Multi-Arquivo: Estrutura, Manifesto e Restauração](#7-snapshot-multi-arquivo-estrutura-manifesto-e-restauração)
8. [Compilation Manifest Hash: Cache Determinístico de Compilação](#8-compilation-manifest-hash-cache-determinístico-de-compilação)
9. [Snapshot Pruning: Política de Retenção e Auditoria](#9-snapshot-pruning-política-de-retenção-e-auditoria)
10. [Matriz de Testes de Falhas Reais & Critérios de Aceitação](#10-matriz-de-testes-de-falhas-reais--critérios-de-aceitação)
11. [Gestão de Ativos, Ações da Árvore & Visualizadores de Mídia](#11-gestão-de-ativos-ações-da-árvore--visualizadores-de-mídia)
12. [Motor `@codemirror/collab` Consolidado, Segurança & Features CodeMirror 6 (28/11/2026)](#12-motor-codemirrorcollab-consolidado-segurança--features-codemirror-6-28112026)

---

## 1. Princípios Arquiteturais, Separação dos 3 Estados & Governança

A plataforma opera sob um modelo híbrido: **sincronização colaborativa em tempo real com Transformação Operacional (OT) via `@codemirror/collab` em memória RAM e persistência transacional periódica desacoplada no PostgreSQL 16**.

$$\text{A digitação não depende do PostgreSQL para acontecer, mas a confirmação de durabilidade depende estritamente dele.}$$

### 1.1 Os Três Estados de Versão/Atualização (Regra Invariante)

| Estado | Símbolo / Localização | Semântica Exata |
| :--- | :--- | :--- |
| **1. Versão sincronizada pelo `@codemirror/collab` (Cliente)** | `getSyncedVersion(state)` em `fileStatesRef` (`CodeMirrorEditor.tsx`) | Última versão da autoridade já drenada via `receiveUpdates` neste `EditorState`. Edições locais ainda não confirmadas ficam em `sendableUpdates(state)` (`unconfirmed`). |
| **2. Atualização aceita pela autoridade no backend (RAM do Pod)** | `CollabEngineService.activeDocs` (`baseVersion + updates.length`, `collabEpoch`) | Pod ordenou, rebaseou (`rebaseUpdates`) e aplicou ao `Text` em memória. **Não** sobrevive a crash de pod ou revogação de posse. |
| **3. Atualização efetivamente persistida no PostgreSQL (Durável)** | `Project.currentVersion` (`active.persistedVersion`), `ProjectFile.content` (Autosave) e `DocumentSnapshot` (Histórico) | Gravação ACID concluída por `DocumentCheckpointService` -> `saveCheckpoint` com fencing (`ownerGeneration`) e versão esperada. Autosaves curtos (`3s`/`15s`/`50` ops) persistem `ProjectFile` + `PERSISTENCE_ACK` sem criar `DocumentSnapshot`. |

### 1.2 As Quatro Camadas de Histórico e Persistência (Padrão Overleaf)

| Camada | Gatilho / Janela | Artefato Técnico | Visível na `HistorySidebar`? |
| :--- | :--- | :--- | :---: |
| **1. Undo/Redo Local (`@codemirror/commands`)** | Contínuo (`newGroupDelay: 500ms`, `minDepth: 300`) | `historyField` em RAM por aba (`EditorState`), remapeado sobre `receiveUpdates` | **Não** (`Ctrl+Z` / `Ctrl+Y` individual por autor) |
| **2. Sequência OT (`@codemirror/collab`)** | A cada `PUSH_UPDATES` (`MAX_RETAINED_UPDATES = 500`) | `updates[]` + `baseVersion` na RAM do Pod Dono (`collabEpoch`) | **Não** (apenas rebase matemático OT) |
| **3. Autosave Durável Silencioso** | `3s` inativo, `15s` contínuo ou `50` ops | `Project.currentVersion` + `ProjectFile.content` + `PERSISTENCE_ACK` | **Não** (atualiza barra para *"Sincronizado"*) |
| **4. Snapshots Históricos & Labels** | Sessão (`5 min` inativo, `30 min` contínuo, fechamento WS/`SIGTERM`) ou ação manual *"Salvar Versão"* (`{ label? }`) | `DocumentSnapshot` (com `manifest` JSONB multi-arquivo) + `SNAPSHOT_SAVED` | **Sim** (com filtro *Todas* \| *Nomeadas*) |

### Taxonomia de Status das Entregas

* **`APROVADO`**: Decisão canônica aprovada e base estrutural em operação.
* **`FASE 7 (PENDENTE)`**: Correção definida pós-auditoria para alinhar código real, multi-pod e `@codemirror/collab`.
* **`PROPOSTO (P1-P3)`**: Especificação técnica refinada e aprovada para execução nas sprints seguintes.
* **`VALIDADO`**: Funcionalidade com cobertura total comprovada por testes automatizados.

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

---

## 2. Modelo de Dados Relacional (`schema.prisma`)

```prisma
// Entidade principal do Artigo / Projeto
model Project {
  id               String            @id @default(uuid())
  name             String
  currentVersion   Int               @default(1)
  ownerGeneration  Int               @default(0) // Token Monotônico de Fencing
  templateId       String?
  template         LatexTemplate?    @relation(fields: [templateId], references: [id], onDelete: SetNull)
  files            ProjectFile[]
  snapshots        DocumentSnapshot[]
  operations       DocumentOperation[]
  comments         ReviewComment[]
  createdAt        DateTime          @default(now())
  updatedAt        DateTime          @updatedAt
  deletedAt        DateTime?
}

// Arquivos que compõem o artigo (árvore virtual)
model ProjectFile {
  id         String   @id @default(uuid())
  projectId  String
  path       String   // ex: "main.tex", "sections/01_intro.tex", "references.bib"
  fileType   String   // "text" | "binary" | "image" | "bib" | "style" | "tex"
  mimeType   String   // "text/x-tex", "text/plain", "image/png"
  sizeBytes  BigInt   // Tamanho exato em bytes
  content    String?  @db.Text // Texto puro para .tex/.bib. Null para binários
  storageKey String?  // Chave MinIO S3 para binários. Null para textos
  createdAt  DateTime @default(now())
  updatedAt  DateTime @updatedAt
  project    Project  @relation(fields: [projectId], references: [id], onDelete: Cascade)

  @@unique([projectId, path])
  @@index([projectId])
}

// Snapshots históricos consolidados com suporte a Multi-Arquivo
model DocumentSnapshot {
  id         String   @id @default(uuid())
  projectId  String
  version    Int      // Versão sequencial consolidada
  content    String   @db.Text // Texto consolidado do arquivo raiz (retrocompatibilidade)
  manifest   Json?    // Manifesto JSONB completo da árvore de arquivos naquela versão
  savedBy    String   // Nome do último autor ou 'Sistema'
  reason     String   // 'checkpoint_50_operacoes', 'versao_inicial', 'release_candidate'
  createdAt  DateTime @default(now())
  project    Project  @relation(fields: [projectId], references: [id], onDelete: Cascade)

  @@index([projectId])
  @@index([createdAt])
}
```

---

## 3. Protocolo WebSocket & Contratos de Comunicação

A comunicação cliente-servidor opera sobre `/ws/documents/:documentId` com autenticação prévia via ticket efêmero (`POST /api/v1/documents/:documentId/ws-ticket`), header `Authorization: Bearer` ou cookie `accessToken`, e validação Zod em runtime via `WsClientMessageSchema`.

### 3.1 Definição de Tipos dos Payloads (Alinhado a `documents.schema.ts` e `collab.types.ts`)

```typescript
// Envelope base das mensagens WebSocket cliente -> servidor
export type ClientWsMessage =
  | { type: 'PUSH_UPDATES'; file: string; version: number; epoch?: string; updates: CollabUpdateJSON[] }
  | { type: 'PULL_UPDATES'; file?: string; version: number; epoch?: string }
  | { type: 'REQUEST_RECONCILE'; file?: string }
  | { type: 'CURSOR_MOVE'; file?: string; position: number; selectionStart?: number; selectionEnd?: number }
  | { type: 'ADD_COMMENT'; comment: { id?: string; file?: string; from: number; to: number; selectedText?: string; content: string } }
  | { type: 'REPLY_COMMENT'; commentId: string; content: string }
  | { type: 'RESOLVE_COMMENT'; commentId: string; status: 'open' | 'resolved' }
  | { type: 'DELETE_COMMENT'; commentId: string }
  | { type: 'RESTORE_SNAPSHOT'; snapshotId: string };

// Envelope base das mensagens WebSocket servidor -> cliente
export type ServerWsMessage =
  | {
      type: 'SYNC_INIT';
      document: DocumentData; // version = persistedVersion (PostgreSQL)
      version: number;        // versão OT atual do mainEntryPath (RAM)
      collabEpoch: string;
      fileVersions?: Record<string, number>;
      comments?: ReviewComment[];
      collaborators: Collaborator[];
    }
  | {
      type: 'PULL_UPDATES_RESPONSE';
      file: string;
      fromVersion: number;
      version: number;        // nova versão OT (Estado 2 - RAM)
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
      type: 'FILE_CONTENT_UPDATED';
      file: string;
      content: string;
      version: number;
      epoch: string;
    }
  | {
      type: 'SNAPSHOT_SAVED';
      snapshot: DocumentSnapshot;
      version: number;        // versão persistida (Estado 3 - PostgreSQL)
      time: string;
    }
  | {
      type: 'PERSISTENCE_ACK';
      snapshotId?: string;    // presente quando o flush materializou DocumentSnapshot; omitido em autosave silencioso
      version: number;        // versão persistida (Estado 3 - PostgreSQL)
      timestamp: number;
    }
  | {
      type: 'SNAPSHOT_RESTORED';
      snapshot: DocumentSnapshot;
      version: number;
      collabVersion: number;
      collabEpoch: string;
      content: string;
      files?: ProjectFile[];
      restoredBy?: string;
      time?: string;
    }
  | {
      type: 'ERROR';
      code?: string;
      message: string;
    };
```

> **Contrato REST Atômico para Arquivos Secundários (`Fase 7`):** `GET /api/v1/documents/:documentId/files/:fileId/content` executa sob `withDocumentLock` (e faz relay para o Pod Dono quando aplicável), retornando `{ id, path, content, version, epoch }` para inicializar o `EditorState` do arquivo secundário sem corrida entre REST e WebSocket.

### 3.2 Diagrama Sequencial de Duplo ACK e Reconexão `@codemirror/collab`

```mermaid
sequenceDiagram
    autonumber
    participant Cli as Autor Reconectando (CodeMirror 6)
    participant Peer as Autor Online
    participant Pod as Pod Dono (Fastify RAM)
    participant PG as PostgreSQL 16

    Note over Cli: Queda de Rede / Offline na Sessão
    Cli->>Cli: Digita offline (acumula em sendableUpdates/unconfirmed sem avançar getSyncedVersion)
    Peer->>Pod: PUSH_UPDATES (file, version, epoch, updates)
    Pod->>Pod: withDocumentLock + rebaseUpdates() (Estado 2 - RAM)
    Pod-->>Peer: PULL_UPDATES_RESPONSE (fromVersion, version, epoch, status: pending_debounce)

    Note over Cli: Rede Restaurada (SYNC_INIT)
    Pod-->>Cli: SYNC_INIT (document, version, collabEpoch, fileVersions)
    alt Mesmo collabEpoch
        Cli->>Pod: PULL_UPDATES (file, version: getSyncedVersion(state), epoch)
        Pod-->>Cli: PULL_UPDATES_RESPONSE (updates desde syncedVer)
        Cli->>Cli: receiveUpdates() + ackCollabPushEffect -> CollabPushPlugin drena unconfirmed
        Cli->>Pod: PUSH_UPDATES (updates locais pendentes)
        Pod->>Pod: rebaseUpdates() e aplica em RAM
        Pod-->>Cli: PULL_UPDATES_RESPONSE (faixa contígua desde clientVersion)
        Pod-->>Peer: PULL_UPDATES_RESPONSE (broadcast com fromVersion e epoch)
    else Novo collabEpoch (Restart/Eviction)
        Cli->>Cli: resyncFileState preserva/reaplica unconfirmed sobre base canônica do arquivo ativo
        Cli->>Pod: PUSH_UPDATES na nova época (se houver delta local preservado)
    end

    Note over Pod: Autosave Silencioso (3s inativo / 15s teto / 50 ops)
    Pod->>PG: saveCheckpoint(snapshot: undefined) com WHERE ownerGeneration = :gen AND currentVersion = :oldVer
    PG-->>Pod: Commit ACID de Project + ProjectFile (Estado 3 - PostgreSQL)
    Pod-->>Cli: PERSISTENCE_ACK (version: persistedVersion)
    Pod-->>Peer: PERSISTENCE_ACK (UI marca 'synced' sem criar item no Histórico)

    Note over Pod: Marco de Sessão (5m inativo / 30m teto / close) ou POST /flush { label? }
    Pod->>PG: saveCheckpoint / createSnapshot (DocumentSnapshot + manifest JSONB)
    PG-->>Pod: Commit ACID do Snapshot Histórico
    Pod-->>Cli: SNAPSHOT_SAVED + PERSISTENCE_ACK
    Pod-->>Peer: SNAPSHOT_SAVED (HistorySidebar adiciona versão deduplicada)
```

---

## 4. Coordenação Distribuída, Relay Multi-Pod & Ciclo Completo de Fencing Token

### 4.1 Posse Única no Redis (Document Ownership) & Relay Pod-to-Pod
Quando o primeiro usuário conecta a um artigo, o Pod tenta adquirir o lease distribuído registrando também sua URL interna (`http://<POD_IP>:<PORT>`):
```bash
SET editor:document:<documentId>:owner '{"podId":"<podId>","internalUrl":"http://<POD_IP>:<PORT>"}' NX EX 15
```
* **Heartbeat e Revogação:** Enquanto houver clientes na sala, um timer a cada 2 segundos renova a chave (`EX 15`). Se `renewDocumentLease` retornar `false` (posse perdida para outro pod), o pod antigo tenta `flushCheckpoint`, descarrega `activeDocs`, encerra a sala WS e **não aceita** novos `PUSH_UPDATES` em RAM.
* **Fail-Closed (`REDIS_FAIL_CLOSED=true`):** Em produção multi-pod (`k8s/manifests/backend-cluster.yaml`), falhas de conexão ou exceções no Redis retornam `{ acquired: false }` (não assumem posse em aberto).
* **Relay Multi-Pod (`NodePort` + `sessionAffinity: ClientIP`):** Se `lease.acquired === false` e `lease.internalUrl` apontar para outro pod saudável, o pod receptor atua como relay transparente para `/ws/documents/:documentId` e para rotas REST de estado quente (`/documents/:id`, `/files/:fileId/content`, `/compile`, `/flush`), evitando o loop `4009` quando coautores em IPs distintos caem em pods diferentes e mantendo zero teclas trafegando pelo Redis.

### 4.2 O Ciclo Atômico no PostgreSQL
A autoridade da geração reside estritamente no PostgreSQL para eliminar vulnerabilidades de TOCTOU e dependência de durabilidade do Redis:

#### Passo 1: Aquisição Atômica da Geração e Registro na Sala (Sob `withDocumentLock`, no handshake WS)
```sql
UPDATE "Project"
SET "ownerGeneration" = "ownerGeneration" + 1,
    "updatedAt" = NOW()
WHERE "id" = :projectId
RETURNING "ownerGeneration";
```
* A verificação de sala vazia (`!currentRoom || currentRoom.size === 0`), aquisição do lease Redis, incremento de `ownerGeneration`, hidratação inicial (`getDocument`) e registro do `ClientMeta` em `documentRooms` ocorrem atomicamente sob o mesmo `withDocumentLock(documentId)`. Coautores que chegam no mesmo milissegundo reutilizam a sala/época recém-aberta sem incrementar `ownerGeneration` em duplicidade. No evento `close`, após `flushCheckpoint`, o pod revalida `latestRoom.size === 0` dentro de `withDocumentLock` antes de executar `releaseDocumentLease`.

#### Passo 2: Persistência do Checkpoint com Igualdade Estrita Incondicional
Toda gravação de checkpoint exige igualdade estrita de `ownerGeneration` e `expectedOldVersion` (sem fallback sem fencing):
```sql
UPDATE "Project"
SET "currentVersion" = :newVersion,
    "updatedAt" = NOW()
WHERE "id" = :projectId
  AND "ownerGeneration" = :myGeneration
  AND "currentVersion" = :expectedOldVersion;
```
* **Comportamento sob Falha:** Se `affectedRows === 0`:
  1. Aborta a transação do PostgreSQL imediatamente via `ROLLBACK`.
  2. Lança exceção `[Fencing Token Conflict]` / `[Conflict]`.
  3. O Pod rejeitado descarrega o documento da sua memória RAM ativa (`deleteActiveDoc(documentId)`).
* **Eviction segura (`evictInactiveDocs`):** Executada sob `withDocumentLock(docId)` e bloqueada enquanto existir sala WebSocket ativa para aquele `documentId`.

---

## 5. Contratos de Implementação Backend (`documents.repository.ts`)

Abaixo está a implementação de referência padrão industrial para a gravação de checkpoints com Fencing Token e manifesto multi-arquivo:

```typescript
export interface CheckpointPayload {
  projectId: string;
  version: number;
  expectedOldVersion: number;
  ownerGeneration: number;
  mainEntryPath: string;
  files: Array<{
    path: string;
    fileType: string;
    mimeType: string;
    content?: string;
    storageKey?: string;
    sha256: string;
  }>;
  savedBy: string;
  reason: string;
}

export class PrismaDocumentsRepository {
  async saveCheckpointAtomic(data: CheckpointPayload): Promise<string> {
    return prisma.$transaction(async (tx) => {
      // 1. Validação Atômica de Fencing Token e Versão Esperada no SQL
      const updateResult = await tx.$executeRaw`
        UPDATE "Project"
        SET "currentVersion" = ${data.version},
            "updatedAt" = NOW()
        WHERE "id" = ${data.projectId}
          AND "ownerGeneration" = ${data.ownerGeneration}
          AND "currentVersion" = ${data.expectedOldVersion};
      `;

      if (updateResult === 0) {
        throw new Error(
          `[Fencing Token Conflict] Pod destronado ou versão divergente. projectId=${data.projectId}, gen=${data.ownerGeneration}, expectedVer=${data.expectedOldVersion}`
        );
      }

      // 2. Upsert Atômico de todos os arquivos textuais alterados
      for (const file of data.files) {
        if (file.content !== undefined) {
          const sizeBytes = BigInt(Buffer.byteLength(file.content, 'utf-8'));
          await tx.projectFile.upsert({
            where: { projectId_path: { projectId: data.projectId, path: file.path } },
            create: {
              projectId: data.projectId,
              path: file.path,
              fileType: file.fileType,
              mimeType: file.mimeType,
              sizeBytes,
              content: file.content,
              storageKey: null,
            },
            update: {
              content: file.content,
              sizeBytes,
            },
          });
        }
      }

      // 3. Montagem do Manifesto Canônico do Snapshot Multi-Arquivo
      const snapshotId = crypto.randomUUID();
      const mainFile = data.files.find((f) => f.path === data.mainEntryPath);

      const manifestPayload = {
        schemaVersion: 1,
        projectId: data.projectId,
        projectVersion: data.version,
        mainEntryPath: data.mainEntryPath,
        files: data.files.map((f) => ({
          path: f.path,
          type: f.fileType,
          sha256: f.sha256,
          storageKey: f.storageKey || null,
          content: f.content !== undefined ? f.content : null,
        })),
      };

      // 4. Inserção do Snapshot Consolidado
      await tx.documentSnapshot.create({
        data: {
          id: snapshotId,
          projectId: data.projectId,
          version: data.version,
          content: mainFile?.content || '',
          manifest: manifestPayload,
          savedBy: data.savedBy,
          reason: data.reason,
        },
      });

      return snapshotId;
    });
  }
}
```

---

## 6. Ciclo de Vida Frontend (`@codemirror/collab`, Multi-Aba, Reconexão & Rede)

### 6.1 Retenção em Sessão, `CollabPushPlugin` e Multi-Aba sem Unmount
* **`collabField` como buffer de sessão (`unconfirmed`):** Toda transação local entra automaticamente em `sendableUpdates(state)` dentro do `EditorState` de cada arquivo (`Map<string, EditorState>` em `CodeMirrorEditor.tsx`), sem avançar `getSyncedVersion(state)`.
* **`clientID` exclusivo por `EditorState`:** `collab({ startVersion })` gera um `clientID` distinto por instância/aba, lido via `getClientID(state)`. Não se utiliza `Web Locks` para bloquear abas locais do mesmo autor.
* **Lock `in-flight` (`CollabPushPlugin`):** Mantém `pushing = true` até o recebimento de `ackCollabPushEffect` (despachado com `receiveUpdates` no `PULL_UPDATES_RESPONSE`) ou timeout de `5000ms`.
* **Recuperação pós-`F5` offline (`PROPOSTO` — não implementado na branch atual):** Caso seja necessária sobrevivência a recarga da aba sem rede, utilizará persistência de rascunho em IndexedDB (`baseEpoch`, `baseContent`, `draftContent`) para conciliação explícita ao receber `SYNC_INIT` (jamais reenviando `APPLY_DELTA` ou `ChangeSet`s órfãos de outra época).

### 6.2 Despacho Imperativo Fora do Batching React (`registerCollabUpdatesListener`)
Updates remotos (`PULL_UPDATES_RESPONSE`) **não** transitam por `useState`. São entregues por callback imperativo direto (`applyCollabUpdatesBatch`):
1. Se `batch.epoch !== collabEpochRef.current`, dispara ressincronização explícita.
2. Se `batch.fromVersion > getSyncedVersion(targetState)` (gap), solicita `PULL_UPDATES` a partir de `getSyncedVersion(targetState)`.
3. Caso contrário, aplica `receiveUpdates(targetState, parsedUpdates)` + `ackCollabPushEffect`, tanto na aba ativa quanto em abas secundárias já abertas em `fileStatesRef`.

### 6.3 Reconexão, `RESYNC_REQUIRED` e Proteção de Abas Secundárias (`Fase 7`)
1. **Mesma `collabEpoch`:** Para cada arquivo aberto em `fileStatesRef`, o cliente envia `PULL_UPDATES` a partir de `getSyncedVersion(state)` e, após drenar updates remotos, o `CollabPushPlugin` envia `sendableUpdates(state)`.
2. **`collabEpoch` diferente / `SNAPSHOT_RESTORED` / `VERSION_OUT_OF_SYNC`:**
   * `resyncFileState` nunca pode gravar o conteúdo de `main.tex` dentro da aba secundária ativa (`activeFile !== rootPath`). Em `SNAPSHOT_RESTORED`, utiliza o conteúdo do arquivo correspondente em `payload.files`; em troca de `collabEpoch`, obtém `{ content, version, epoch }` do arquivo ativo.
   * Antes de recriar o `EditorState`, verifica `sendableUpdates(oldState)`: havendo edições locais não confirmadas, preserva/reaplica o delta local como transação sobre a nova base canônica (gerando novo item em `unconfirmed` na nova época) em vez de descartá-lo silenciosamente.
3. **Abertura de arquivo secundário:** Consome `{ id, path, content, version, epoch }` retornados atomicamente por `GET /documents/:documentId/files/:fileId/content`, evitando descompasso entre conteúdo REST e `fileCollabVersions` do WebSocket.
4. **Fonte única de posições de comentários:** `commentsField` mapeia `from`/`to` via `tr.changes.mapPos(...)`; atualizações de metadados (`COMMENT_REPLIED` / `COMMENT_RESOLVED`) não devem reverter posições já remapeadas localmente.

### 6.4 `NetworkConnectivityBoundary` & Gestão de Conectividade do Navegador
Para garantir que o estado de conectividade reflita instantaneamente a realidade da máquina física ou emulações via DevTools, o frontend implementa o `NetworkStatusProvider` (`NetworkConnectivityBoundary`):

1. **Escuta Reativa de Eventos de Rede:** `window.addEventListener('online' / 'offline')`, `navigator.onLine` e sincronização com `onlineManager.setOnline(isOnline)` do TanStack Query.
2. **Desconexão Proativa e Modo Somente Leitura Offline:** Ao transicionar para `!isOnline`, o hook `useCollabWebSocket` fecha o WebSocket de forma limpa, pausa reconexões e `EditorWorkspace` aplica `readOnly={isReviewer || !isOnline}`.
3. **Indicadores Visuais Distintos dos 3 Estados:**
   - **`offline`:** `!isConnected || !isOnline` -> exibe `WifiOff` (`"Modo Offline (Somente Leitura)"`).
   - **`pending_debounce` / `saving`:** alterações aceitas em RAM do Pod (`PULL_UPDATES_RESPONSE`), aguardando checkpoint no PostgreSQL (`"Aguardando salvamento (3s)"`).
   - **`synced`:** confirmado após `SNAPSHOT_SAVED` / `PERSISTENCE_ACK` no PostgreSQL.
4. **Reconexão Single-Flight com Backoff Exponencial + Jitter:** `useCollabWebSocket` aplica trava `connectingInFlight` + `AbortController` no `issueWsTicket` (evitando conexões duplicadas em `<StrictMode>`) e só dispara reconexão imediata por rede na borda real `offline -> online` (`!wasOnline && isOnline`). Em quedas inesperadas, reconecta com backoff (`1s` até `30s` + jitter), interrompendo apenas em códigos terminais (`4001`, `4003`, `4004`) ou após 10 recusas `4009`.

---

## 7. Snapshot Multi-Arquivo: Estrutura, Manifesto e Restauração

### 7.1 Schema JSONB do Manifesto (`schemaVersion: 1`)

```json
{
  "$schema": "http://json-schema.org/draft-07/schema#",
  "title": "DocumentSnapshotManifest",
  "type": "object",
  "properties": {
    "schemaVersion": { "type": "integer", "const": 1 },
    "projectId": { "type": "string", "format": "uuid" },
    "projectVersion": { "type": "integer" },
    "mainEntryPath": { "type": "string" },
    "files": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "path": { "type": "string" },
          "type": { "type": "string", "enum": ["text", "binary", "image", "bib", "style", "tex"] },
          "sha256": { "type": "string" },
          "storageKey": { "type": ["string", "null"] },
          "content": { "type": ["string", "null"] }
        },
        "required": ["path", "type", "sha256"]
      }
    }
  },
  "required": ["schemaVersion", "projectId", "projectVersion", "mainEntryPath", "files"]
}
```

### 7.2 Imutabilidade de Binários no MinIO
Arquivos enviados para o MinIO utilizam particionamento estrito baseado no hash SHA-256 do conteúdo:
```
projects/{projectId}/assets/{sha256}-{sanitizedFilename}
```
* **Garantia:** Como a chave é baseada no hash, uma figura substituída no artigo gera uma nova chave. Os snapshots antigos continuam apontando eternamente para o binário exato daquela versão histórica.

### 7.3 Restauração por Substituição Integral (Rollback Fiel)
Ao restaurar uma versão histórica:
1. A transação lê o `manifest` do `DocumentSnapshot`.
2. Remove da tabela `ProjectFile` qualquer arquivo que não conste no manifesto da versão restaurada (eliminando arquivos criados posteriormente).
3. Atualiza o conteúdo dos arquivos existentes e recria arquivos que haviam sido deletados.
4. Incrementa o `currentVersion` do projeto no PostgreSQL e emite evento de recarga para a sala WebSocket.

### 7.4 Políticas de Materialização de Snapshots e Versões Nomeadas (*Labels*)
Para impedir poluição do histórico e inflação de JSONB por pausas normais de digitação, `DocumentSnapshot` é estritamente desacoplado do Autosave de 3 segundos:
1. **Autosave Silencioso (`flushAutosave`):** Gatilhos de `3s` inativo, `15s` contínuo e `50` ops chamam `saveCheckpoint` com `snapshot: undefined`, atualizando `ProjectFile` + `Project.currentVersion` e emitindo `PERSISTENCE_ACK`, mantendo `hasUnsnapshottedChanges = true`.
2. **Snapshots Automáticos de Sessão (`reason = 'session_checkpoint'`):** Gerados apenas quando `hasUnsnapshottedChanges === true` e ocorre **(a)** `5 min` sem novas edições (`SESSION_SNAPSHOT_IDLE_MS`), **(b)** `30 min` de escrita contínua (`SESSION_SNAPSHOT_MAX_WAIT_MS`) ou **(c)** desconexão do último cliente da sala WS, eviction de inatividade ou `SIGTERM`/`SIGINT`.
3. **Versões Nomeadas pelo Autor (`POST /api/v1/documents/:documentId/flush` com `{ label?: string }`):**
   * Funciona inclusive quando `pendingOps === 0` (após o autosave de 3s já ter persistido os arquivos no PostgreSQL).
   * Se `label` for informado (até 80 caracteres), grava `reason = "label:" + label` e `manifest.label = label`; caso contrário, `reason = "manual"`.
   * A `HistorySidebar` oferece filtro **Todas | Nomeadas** (estilo *Overleaf All Updates vs. Labels*) e deduplica entradas por `snapshot.id`.
4. **Consulta de Histórico com Preservação de Marcos (`getSnapshots`):** combina até `100` sessões recentes com `100%` dos snapshots perenes (`versao_inicial`, `manual`, `label:*`, `rollback_snapshot_*`), ordenados por `(version DESC, createdAt DESC)`, garantindo que marcos manuais e a versão inicial nunca sejam truncados por sessões automáticas.

---

## 8. Compilation Manifest Hash: Cache Determinístico de Compilação

Para impedir re-compilações desnecessárias que consomem CPU e memória dos workers TeX Live, o backend calcula o **Compilation Manifest Hash**:

$$H = \text{SHA256}(\text{CanonicalCompilationManifest})$$

### Estrutura Canônica Serializada

```json
{
  "mainEntryPath": "main.tex",
  "templateId": "ieee-artigo",
  "compiler": {
    "imageDigest": "sha256:d84f8...",
    "engine": "pdflatex",
    "bibliographyTool": "bibtex"
  },
  "files": [
    { "path": "main.tex", "sha256": "4b227..." },
    { "path": "references.bib", "sha256": "8f31a..." }
  ],
  "assets": [
    { "path": "figures/arch.png", "sha256": "e3b0c..." }
  ]
}
```

* **Comportamento de Execução:**
  1. Se existir um PDF no MinIO com a chave `compilations/cache/{projectId}/{hash}.pdf`, o backend retorna a URL pré-assinada imediatamente com status `HTTP 200 (Cache Hit)`.
  2. Caso contrário, despacha o job para o `compiler`, grava o PDF no MinIO e atualiza o hash de compilação.

---

## 9. Snapshot Pruning: Política de Retenção e Auditoria

Para evitar crescimento desenfreado da tabela `DocumentSnapshot`, a rotina opera sob regras estritas de governança:

### 9.1 Matriz de Retenção

| Idade do Snapshot | Regra de Retenção |
| :--- | :--- |
| **0 a 48 horas** | Retenção de 100% dos checkpoints automáticos. |
| **3 a 30 dias** | Compactação: retém 1 checkpoint representativo por dia (o último gravado no dia). |
| **Mais de 30 dias** | Expurgado, **exceto** se atender à regra de imunidade. |
| **Regra de Imunidade** | **Nunca expurgar** se referenciado por `Release`, `ReleaseCandidate`, marco NIT ou se for versão manual/nomeada (`reason = 'manual'` ou `reason LIKE 'label:%'`). |

### 9.2 Execução Segura em Lotes
A rotina roda como um cron job noturno executando exclusões em lotes pequenos (`LIMIT 100`) com pausas de 500ms para não gerar contenção de locks na tabela:
```sql
DELETE FROM "DocumentSnapshot"
WHERE "id" IN (
  SELECT "id" FROM "DocumentSnapshot"
  WHERE "createdAt" < NOW() - INTERVAL '30 days'
    AND "reason" LIKE 'checkpoint_%'
    AND "id" NOT IN (SELECT "snapshotId" FROM "ReleaseCandidate" WHERE "snapshotId" IS NOT NULL)
  LIMIT 100
);
```

---

## 10. Matriz de Testes de Falhas Reais & Critérios de Aceitação

A promoção do código para o status `VALIDADO` exige aprovação nos seguintes testes automatizados de integração e estresse:

| ID | Cenário de Teste de Caos | Ação de Simulação | Resultado Esperado Obrigatório | Status |
| :---: | :--- | :--- | :--- | :---: |
| **T01** | Queda do Pod Dono | `kill -9` no processo Node.js durante digitação contínua. | Clientes reconectam no novo Pod eleito, detectam novo `collabEpoch` e preservam/reaplicam `unconfirmed` sem perda de texto nem sobrescrita de aba secundária. | `VALIDADO` |
| **T02** | Pod Zumbi retorna de GC | Pausa de thread de 16s no Pod A; Pod B assume; heartbeat detecta `renewDocumentLease === false`. | Pod A revoga posse em RAM imediatamente; PostgreSQL rejeita eventual gravação tardia com `[Fencing Token Conflict]` mesmo se `ownerGeneration === 0` no banco antigo. | `VALIDADO` |
| **T03** | Concorrência de Posse Multi-Pod | Coautores em IPs distintos em cluster `replicas: 2` (`NodePort: 30080`). | Pod não-dono faz relay WS e REST quente para o Pod Dono (`lease.internalUrl`) sem loop `4009` nem split-brain. | `VALIDADO` |
| **T04** | Queda de Rede na Sessão (Offline) | Cliente perde rede temporariamente com `unconfirmed` no `collabField`, depois reconecta. | Na mesma época, `PULL_UPDATES` + `CollabPushPlugin` drenam `unconfirmed` sem duplicação. *(Pós-`F5` offline permanece `PROPOSTO` até implementação de rascunho em IndexedDB).* | `VALIDADO` |
| **T05** | Múltiplas Abas Locais do Mesmo Usuário | Usuário abre o mesmo artigo na Aba A e Aba B do navegador. | Cada `EditorState` possui `clientID` exclusivo via `collab({ startVersion })`, colaborando simultaneamente via OT sem perder edições nem exigir Web Lock exclusivo. | `VALIDADO` |
| **T06** | Rollback Multi-Arquivo | Restauração de snapshot v10 onde um arquivo `sec2.tex` foi excluído na v15. | O rollback recria `sec2.tex`, devolve todos os arquivos ao estado exato da v10 e atualiza a aba ativa com o conteúdo do próprio arquivo restaurado. | `VALIDADO` |
| **T07** | Substituição de Imagem | Usuário faz upload de nova versão de `logo.png`. | Nova chave MinIO gerada; snapshot anterior continua exibindo a imagem antiga. | `VALIDADO` |
| **T08** | Cache de Compilação | Usuário clica em compilar duas vezes sem alterar o texto. | Segunda requisição retorna em $< 50$ms com PDF servido diretamente do cache MinIO. | `PROPOSTO` |
| **T09** | Imunidade no Pruning | Execução de rotina de limpeza sobre projeto antigo com Release formal. | Snapshots de Release e RC permanecem 100% intactos no PostgreSQL. | `PROPOSTO` |
| **T10** | ACK Perdido na Reconexão | Cliente envia `PUSH_UPDATES`; servidor aceita; rede cai antes da resposta; cliente reenvia/reconecta. | `PULL_UPDATES_RESPONSE` devolve faixa contígua desde `clientVersion` (mesmo após deduplicação), drenando `unconfirmed` sem duplicar caracteres. | `VALIDADO` |
| **T11** | Abertura Concorrente de Secundário | Coautor edita `refs.bib` enquanto outro usuário abre a aba `refs.bib` pela 1ª vez. | `GET /files/:fileId/content` retorna `{ content, version, epoch }` atomicamente sob `withDocumentLock`, sem descompasso no `collab({ startVersion })`. | `VALIDADO` |
| **T12** | Eviction durante Leitura Ativa | Usuário permanece conectado por >10 min sem digitar e depois insere texto/comentário. | `evictInactiveDocs` respeita `withDocumentLock` e não evicta documento com sala WS ativa. | `VALIDADO` |
| **T13** | Autosave Silencioso vs. Snapshots & Labels | Autor digita com pausas de 3s e depois cria versão nomeada `"Submissão IEEE"` mesmo com `pendingOps === 0`. | Autosaves de 3s/15s/50 ops gravam `ProjectFile` + `PERSISTENCE_ACK` com `0` snapshots intermediários; versão nomeada e encerramento de sessão criam `DocumentSnapshot` sem duplicatas. | `VALIDADO` |

---

## 11. Gestão de Ativos, Ações da Árvore & Visualizadores de Mídia

### 11.1 Taxonomia de Arquivos do Projeto (`ProjectFileType`)
O editor classifica e trata os nós da árvore com base em sua semântica de conteúdo, aplicando resolução estrita no frontend e backend:

```typescript
export type ProjectFileType = 'tex' | 'bib' | 'style' | 'image' | 'pdf' | 'folder' | 'other';
```

A resolução de tipo utiliza inferência defensiva orientada pela extensão do arquivo, sobrepondo classificações genéricas (`binary` ou `other`):
* **`tex`**: `.tex` (arquivo principal e módulos seccionais LaTeX).
* **`bib`**: `.bib` (bases bibliográficas BibTeX).
* **`style`**: `.sty`, `.cls` (arquivos de pacote de estilo e classe documental).
* **`image`**: `.png`, `.jpg`, `.jpeg`, `.gif`, `.svg` (figuras, gráficos e diagramas armazenados no MinIO).
* **`pdf`**: `.pdf` (documentos suplementares, referências pré-publicadas e figuras vetoriais compiladas).
* **`other`**: Arquivos auxiliares diversos.

---

### 11.2 Menu Contextual da Árvore de Arquivos (`FileTreeSidebar`)
Para substituir o botão estático de lixeira e o diálogo nativo `window.confirm()`, a árvore adota o padrão de menu suspenso ancorado:

1. **Gatilho de Ações (`MoreVertical`):**
   * Cada nó da árvore exibe um `IconButton` com ícone de três pontinhos verticais (`MoreVertical`, 14px), ativado via hover ou quando o menu estiver aberto.
   * Totalmente acessível via teclado (`aria-label="Opções do arquivo {fileName}"`).
2. **Opções do Menu (`MuiMenu`):**
   * **Baixar arquivo (`Download`):** Disponível para qualquer arquivo (inclusive `main.tex`).
   * **Copiar snippet LaTeX (`Copy`):** Disponível condicionalmente para arquivos do tipo `image`, gerando o bloco `\begin{figure}[htbp]...\end{figure}`.
   * **Excluir arquivo (`Trash2`):** Exibido para todos os arquivos que não sejam o ponto de entrada principal (`!file.isMain`). Ação estilizada em vermelho (`color: 'error.main'`).
3. **Modal de Confirmação de Exclusão (`Dialog`):**
   * Implementado com `MuiDialog` estilizado e não-bloqueante.
   * Cabeçalho de atenção com ícone `AlertTriangle`.
   * Corpo textual exibindo o nome exato do arquivo a ser destruído e alerta de que a ação é irreversível.
   * Botões de ação: *"Cancelar"* (foco padrão) e *"Excluir"* (cor de erro, com `CircularProgress` durante a execução da mutação).

---

### 11.3 Mecanismo de Download Seguro de Arquivos
O download opera através de blob seguro com preservação de cabeçalhos de autenticação (`Authorization: Bearer <token>`):
* **Para ativos gerenciados (`file.id` no MinIO):**
  ```typescript
  const response = await httpClient.get(`/documents/${documentId}/files/${file.id}/raw`, {
    responseType: 'blob',
  });
  const blobUrl = URL.createObjectURL(response.data);
  const anchor = document.createElement('a');
  anchor.href = blobUrl;
  anchor.download = file.name;
  anchor.click();
  URL.revokeObjectURL(blobUrl);
  ```
* **Para o documento principal (`main.tex`):**
  O download instancia um `Blob([documentContent], { type: 'text/x-tex;charset=utf-8' })` e dispara o download imediato, garantindo paridade com a versão mais recente em edição.

---

### 11.4 Workspace Polimórfico de Visualização (`EditorWorkspace`)
A área central do editor chaveia a renderização em função do tipo de arquivo ativo na aba selecionada (`EditorTabBar`):

```tsx
{activeFileType === 'image' ? (
  <EditorImageViewer
    documentId={documentId}
    file={activeProjectFile}
    onInsertSnippet={handleInsertSnippet}
  />
) : activeFileType === 'pdf' ? (
  <EditorPdfDocumentViewer
    documentId={documentId}
    file={activeProjectFile}
  />
) : (
  <CodeMirrorEditor
    key={documentId}
    content={currentEditorContent}
    ...
  />
)}
```

* **`EditorImageViewer`:**
  * Preview centralizado com fundo xadrez sutil para transparência PNG/SVG.
  * Controles de zoom (Zoom In, Zoom Out, 100%, Fit).
  * Painel de propriedades: dimensões reais, peso em KB e MIME type.
  * Botões de ação direta: "Baixar Imagem" e "Copiar Código LaTeX".
* **`EditorPdfDocumentViewer`:**
  * Renderizador de visualização de arquivos PDF anexos ao artigo acadêmico (desacoplado do painel `PdfPreview` que exibe a saída compilada do LaTeX).
  * Permite consulta lado a lado de referências científicas durante a produção textual.

---

## 12. Motor `@codemirror/collab` Consolidado, Segurança & Features CodeMirror 6 (28/11/2026)

Esta seção atualiza e substitui os contratos legados (`APPLY_DELTA`, `DELTA_BROADCAST`, `ACK_DELTA`, reconciliação em `SNAPSHOT_SAVED` e `key={activeFile}`) da versão anterior desta especificação.

### 12.1 Contratos WebSocket Canônicos (Validados via `WsClientMessageSchema`)

* **Handshake Autenticado por Ticket Efêmero:**
  * O cliente obtém um ticket JWT de 60s (`purpose: 'ws-ticket'`, vinculado ao `documentId`) via `POST /api/v1/documents/:documentId/ws-ticket` (protegido por `verifyJwt` + `checkDocumentAccess`).
  * O endpoint `/ws/documents/:documentId` aceita `?ticket=...`, `Authorization: Bearer ...` ou cookie `accessToken`. Conexões sem JWT válido (`4001`), sem permissão (`4003`), para documento inexistente (`4004`) ou em Pod sem lease (`4009`) são encerradas antes do `SYNC_INIT`.
* **Protocolo OT Único (`PUSH_UPDATES` / `PULL_UPDATES` / `RESYNC_REQUIRED`):**
  * `SYNC_INIT`: envia `{ document, version, collabEpoch, fileVersions, comments, collaborators }`.
  * `PUSH_UPDATES`: envia `{ type: 'PUSH_UPDATES', file, version, epoch, updates }` onde `changes` é validado por `ChangeSetJsonSchema`.
  * `PULL_UPDATES_RESPONSE`: inclui `{ file, fromVersion, version, epoch, updates, author?, status? }`. O remetente sempre recebe a faixa contígua desde `clientVersion` (mesmo se `rebasedUpdates` ficar vazio por deduplicação) para drenar `unconfirmed`.
  * `RESYNC_REQUIRED`: emitido quando `epoch !== active.collabEpoch` ou `clientVersion` está fora da janela retida (`[baseVersion .. baseVersion + updates.length]`, com `MAX_RETAINED_UPDATES = 500`).
  * Mensagens `APPLY_DELTA` e `reconcileContent` sobre sessões ativas foram descontinuadas porque `collabField` só ignora `collabReceive` (e não `Transaction.remote.of(true)`).

### 12.2 Ciclo de Vida Frontend (`CollabPushPlugin` + `Map<string, EditorState>`)

* **`clientID` único por instância:** `collab({ startVersion })` gera automaticamente um `clientID` exclusivo por `EditorState`, lido via `getClientID(view.state)`.
* **Lock Assíncrono `in-flight`:** `CollabPushPlugin` mantém `pushing = true` até receber `ackCollabPushEffect` (despachado em conjunto com `receiveUpdates`) ou timeout de 5s, evitando envios duplicados.
* **Gap Recovery:** Ao receber `PULL_UPDATES_RESPONSE` com `fromVersion > getSyncedVersion(state)`, o editor solicita `PULL_UPDATES` desde `getSyncedVersion(state)` antes de aplicar novos pacotes.
* **Multi-Aba sem Unmount:** `CodeMirrorEditor` preserva `Map<string, EditorState>` por arquivo aberto e alterna com `view.setState(...)`, mantendo `collabField`, `unconfirmed` e histórico `undo/redo` vivos inclusive para updates recebidos em abas em background.
* **Decomposição Backend (SOLID):** `DocumentsService` delega para `CollabEngineService` (com `withDocumentLock`), `DocumentCheckpointService`, `ProjectFilesService` (`IObjectStorage` + anti-IDOR), `LatexCompilerService` (`ITelemetryPublisher`) e `ReviewCommentsService` (remapeamento `mapPos` multi-arquivo).

### 12.3 Padronização e Correções das Features CodeMirror 6

| Feature CodeMirror 6 | Inconsistência Identificada | Correção Aplicada |
| :--- | :--- | :--- |
| **History (`Undo`/`Redo`)** | Botões e menu `Edit` permaneciam habilitados em `readOnly` (`isReviewer` / offline) e não devolviam foco ao editor após clique. | `triggerUndo`/`triggerRedo` verificam `view.state.readOnly` e chamam `view.focus()`; `EditorHistoryControls` e menu `Edit` recebem `disabled={isReviewer \|\| !isConnected \|\| !isOnline}`. |
| **Search (`@codemirror/search`)** | Item de menu `Edit -> Localizar (Ctrl+F)` fechava o menu sem abrir a busca; frases `regexp` e substituições sem tradução. | Ação `openSearch` registrada via `openSearchPanel(view)` e conectada ao `IdeNavbar`; dicionário `editorPhrases.ts` completado em pt-BR. |
| **Autocompletar & Hover BibTeX** | `bibContent` nunca era passado ao `CodeMirrorEditor`; `createBibHoverTooltip` usava `innerHTML` sem sanitização (risco de XSS). | `EditorWorkspace` agrega os arquivos `.bib` (incluindo edições em memória) e injeta `bibContent`; tooltip construído com `document.createElement` + `textContent`. |
| **Syntax Highlighting** | `defaultHighlightStyle` era aplicado em Dark Mode com baixo contraste sobre `#0B0F17`. | `codeMirrorDarkSyntaxHighlighting` (`HighlightStyle.define`) alternado via `themeCompart` junto com `codeMirrorDarkTheme`. |
| **Linting (`@codemirror/lint`)** | Linter LaTeX e LanguageTool rodavam também em arquivos `.bib`/`.cls`/`.sty`. | `latexLinterSource` e `grammarLinterSource` restringidos a arquivos `.tex`. |
| **Code Folding (`@codemirror/language`)** | `latexFoldService` não ignorava comentários `%` nem blocos `\begin{env}...\end{env}` em linha única; tooltips do gutter sem tradução. | Guarda `/^\s*%/` e checagem de fechamento na mesma linha; frases `Fold line`, `Unfold line`, `Folded lines`, `Unfolded lines`, `folded code`, `unfold`, `to` traduzidas. |
| **Accessibility** | Editor sem `aria-label` descritivo em `contentAttributes`. | `EditorView.contentAttributes` inclui `'aria-label': 'Editor de código LaTeX'`. |
| **Diff/Merge (`@codemirror/merge`)** | `EditorDiffViewer` comparava `snapshot.content` (sempre raiz) com `currentEditorContent` (que podia ser um `.bib` ativo). | `EditorDiffViewer` recebe `documentData.content` (documento raiz). |
| **Status Bar** | Rótulo exibia `"Buffer Redis (3s)"` para debounce em RAM do Pod e mensagens divergentes no offline. | Alinhado para `"Aguardando salvamento (3s)"` e `"Modo Offline (Somente Leitura)"` em `EditorStatusBar` e `IdeNavbar`. |

### 12.4 Configurações, LanguageTool Proxy & Compilação Parametrizada

#### 12.4.1 Acesso ao `SettingsModal` e Fluxo do Editor
* **Layout sem Corte Vertical:** `EditorPage` aplica `height: '100%'` (`minHeight: 0`) e `EditorWorkspace` aplica `height: '100%'` no estado de carregamento dentro de `AuthorLayout`, garantindo que a barra inferior do `ActivityRail` permaneça integralmente visível.
* **Estado Compartilhado:** `CollabEditorContext` expõe `showSettings` / `setShowSettings`, acionáveis pelo `ActivityRail` e pelo `IdeNavbar` (menu `View` e botão de configurações).

#### 12.4.2 Fluxo Canônico do Corretor LanguageTool (Anti-Tempestade & Anti-OOM)

```mermaid
sequenceDiagram
    autonumber
    participant CM as CodeMirrorEditor (delay 2500ms)
    participant API as Backend LanguageToolService
    participant Redis as Redis Cache (TTL 120s)
    participant LT as LanguageTool 6.8 JVM (Xmx 1536m)

    Note over CM: Edição local/remota (update.docChanged)
    CM->>CM: grammarAbortRef.abort() cancela request anterior
    CM->>CM: Mascareia LaTeX (prepareLatexForLint) & checa hash local
    alt Texto idêntico ao último check válido
        CM-->>CM: Reutiliza diagnósticos em memória (0 HTTP)
    else Texto alterado e modo escrita online
        CM->>API: POST /api/v1/languagetool/check (Bearer JWT + AbortSignal)
        API->>API: Valida Zod + limite LANGUAGETOOL_MAX_TEXT_CHARS
        API->>Redis: GET lt:v2:<sha256(lang + text)>
        alt Cache Hit no Redis
            Redis-->>API: JSON Matches
            API-->>CM: 200 OK (Matches em <1ms)
        else Cache Miss -> Single-Flight Map
            API->>LT: POST /v2/check (reutiliza Promise se já houver in-flight idêntica)
            alt Todos assinantes abortam (waiters == 0)
                API--xLT: Aborta fetch upstream (libera thread JVM)
            else Sucesso LanguageTool
                LT-->>API: 200 JSON Matches
                API->>Redis: SET lt:v2:<sha256> EX 120
                API-->>CM: 200 OK (Matches)
            end
        end
    end
```

* **Política Zero-Fallback:** indisponibilidade de rede/timeout (`25000ms`), payload inválido, HTTP não-OK upstream ou texto acima do limite retornam `413` / `502` / `503` explícitos e exibem alerta no `EditorStatusBar` (nunca `{ matches: [] }`).

| Variável de Ambiente | Padrão (`env.ts`) | Docker Compose (Dev) | Kubernetes (Prod) | Finalidade |
| :--- | :--- | :--- | :--- | :--- |
| `LANGUAGETOOL_URL` | `http://127.0.0.1:8010` | `http://languagetool:8010` | `http://languagetool:8010` | Endpoint HTTP do servidor LanguageTool |
| `LANGUAGETOOL_TIMEOUT_MS` | `25000` | `25000` | `25000` | Timeout por verificação (inclui warm-up JVM) |
| `LANGUAGETOOL_CACHE_TTL_SECONDS` | `120` | `120` | `120` | TTL do cache SHA-256 compartilhado no Redis |
| `LANGUAGETOOL_MAX_TEXT_CHARS` | `100000` | `100000` | `100000` | Limite máximo aceito antes de retornar `400`/`413` |
| `Java_Xmx` (`languagetool`) | — | `1536m` | `1536m` (limit `2Gi`) | Heap máxima da JVM LanguageTool contra OOM |

#### 12.4.3 Propagação Integral de `EditorSettings`

| Preferência (`EditorSettings`) | Camada de Consumo | Comportamento Efetivo |
| :--- | :--- | :--- |
| `uiLanguage` (`pt-BR` \| `en`) | `SettingsModal`, `IdeNavbar`, `EditorHeader`, `ActivityRail`, `EditorStatusBar`, `PdfPreview`, `CodeMirrorEditor` | Atualiza todos os rótulos via `getTranslations(uiLanguage)` e reconfigura frases nativas do CodeMirror via `phrasesCompart`. |
| `spellcheck`, `spellcheckLanguage` | `CodeMirrorEditor` + `LanguageToolService` | Liga/desliga `grammarLinterCompart` (`delay: 2500`) e `spellcheckCompart`, consultando o idioma selecionado (`pt-BR` / `en-US`). |
| `invertPdfDark` | `EditorWorkspace` → `PdfPreview` | Aplica `invert(0.9) hue-rotate(180deg) contrast(1.05)` sobre o `iframe` do PDF quando `themeMode === 'dark' && invertPdfDark`. |
| `engine` (`pdflatex` \| `xelatex` \| `lualatex`) | `CollabEditorContext` → `CompileDocumentBodySchema` → `compiler/src/server.ts` | Seleciona dinamicamente o binário TeX Live permitido na whitelist do compilador e exibe o engine ativo em `PdfPreview`. |
| `draftMode`, `stopOnError` | Backend `LatexCompilerService` → `compiler/src/server.ts` | `draftMode` ignora downloads `binary_url` e injeta `\PassOptionsToPackage{draft}{graphicx}`; `stopOnError` passa `-halt-on-error`. |
| `autoCompile` | `CollabEditorContext` | Recompila automaticamente com debounce de `1500ms` após alterações sincronizadas enquanto conectado e online. |
