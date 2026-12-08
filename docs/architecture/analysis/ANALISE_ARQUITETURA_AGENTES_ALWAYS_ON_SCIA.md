# 🔬 Análise Técnica e Arquitetural: Evolução para Agentes "Always-On" no SCIA

> **Plataforma:** SCIA — Scientific Collaboration and Intelligent Assistance (`sci-latex-vscode`)  
> **Tema:** Auditoria da camada de Agentes de IA (`ai-service` & `backend`), identificação de lacunas de durabilidade/proatividade e proposta arquitetural *Always-On*  
> **Data:** 06 de Dezembro de 2026  
> **Status:** Relatório de Auditoria Arquitetural & Proposta de Evolução (Pré-ADR)  
> **Referências Cruzadas:** [ADR-006](../adrs/adr-006-sciai-integration-architecture.md), [ADR-008](../adrs/adr-008-workflow-6-etapas-revisao-desacoplamento-git.md), [ADR-012](../adrs/adr-012-m2m-security-evolution.md), [ADR-013](../adrs/adr-013-observabilidade-on-premise-licenca-zero.md), [ADR-015](../adrs/adr-015-postgresql-scalability-ha-pgbouncer-and-read-replicas.md), [ADR-016](../adrs/adr-016-scia-literature-intelligence-paper-analysis-and-react-flow.md), [ADR-018](../adrs/adr-018-aiops-copilot-mcp-root-cause-analysis-admin-center.md)

---

## 📑 Sumário Executivo

1. [Objetivo e Escopo da Auditoria](#1-objetivo-e-escopo-da-auditoria)
2. [Fotografia Atual: O que Já Está Maduro vs. Como Operam os Agentes](#2-fotografia-atual-o-que-já-está-maduro-vs-como-operam-os-agentes)
3. [Matriz das 5 Lacunas Técnicas e de Produto Identificadas](#3-matriz-das-5-lacunas-técnicas-e-de-produto-identificadas)
   - 3.1. [Lacuna 1 (Crítica): `MemorySaver` em RAM Quebrando Retomadas Multi-Pod na Belisa](#31-lacuna-1-crítica-memorysaver-em-ram-quebrando-retomadas-multi-pod-na-belisa)
   - 3.2. [Lacuna 2: Contratos Assíncronos `/runs` (`AiRun` / `AiProposal`) Ainda em Stub](#32-lacuna-2-contratos-assíncronos-runs-airun--aipropoal-ainda-em-stub)
   - 3.3. [Lacuna 3: AIOps Copilot SRE 100% Passivo Diante de Incidentes Reais](#33-lacuna-3-aiops-copilot-sre-100-passivo-diante-de-incidentes-reais)
   - 3.4. [Lacuna 4: Fase 7 do Roadmap sem Guardião Proativo de Prazos e Gatekeepers](#34-lacuna-4-fase-7-do-roadmap-sem-guardião-proativo-de-prazos-e-gatekeepers)
   - 3.5. [Lacuna 5: Análise Bibliográfica em Lote (`analyze-batch`) Síncrona e Bloqueante](#35-lacuna-5-análise-bibliográfica-em-lote-analyze-batch-síncrona-e-bloqueante)
4. [Decisão de Tier Arquitetural para o SCIA (Por que Tier 1+ Vence)](#4-decisão-de-tier-arquitetural-para-o-scia-por-que-tier-1-vence)
5. [Regras Críticas de Compatibilidade com PgBouncer (`:6543`) e Isolamento de Bases](#5-regras-críticas-de-compatibilidade-com-pgbouncer-6543-e-isolamento-de-bases)
6. [Arquitetura Alvo Recomendada (*Target State*) e os 4 Escudos Obrigatórios](#6-arquitetura-alvo-recomendada-target-state-e-os-4-escudos-obrigatórios)
7. [Plano Incremental de Adoção Sugerido](#7-plano-incremental-de-adoção-sugerido)

---

## 1. Objetivo e Escopo da Auditoria

Avaliar os agentes de Inteligência Artificial atualmente implementados e especificados no monorepo `sci-latex-vscode` — tanto no **domínio científico (`SciAI / Belisa / Literature Intelligence`)** quanto no **domínio operacional (`AIOps SRE Copilot`)** — sob a ótica da arquitetura de **Agentes "Always-On" (*Event-Driven + Durable Execution*)**.

O objetivo central é identificar onde o modelo atual (puramente síncrono sob demanda HTTP/SSE) gera **fragilidades técnicas** ou deixa **valor de produto na mesa**, propondo uma evolução aderente à infraestrutura já homologada no SCIA sem introduzir *over-engineering*.

---

## 2. Fotografia Atual: O que Já Está Maduro vs. Como Operam os Agentes

### 2.1 Ativos Arquiteturais Sólidos Já Presentes no Repositório
A fundação do SCIA já resolve com excelência vários desafios clássicos de sistemas distribuídos:
- **Fencing Token Monotônico (`ownerGeneration`):** Já aplicado em `Project` para proteger checkpoints do editor colaborativo contra *split-brain* e pods zumbis (ADR-007.1).
- **Connection Pooling de Alta Escala:** PostgreSQL 16 protegido pelo `sci_latex_pgbouncer` na porta `6543` em `POOL_MODE: transaction` (ADR-015), com segregação física entre `sci_latex_db` (negócio) e `sci_aiops_db` (operação/SRE).
- **Segurança M2M Criptográfica:** Tokens JWT assinados com escopos restritos entre `backend` (Fastify) e `ai-service` (FastAPI) via `verify_m2m_token` (ADR-012).
- **Observabilidade & LLMOps On-Premise:** Rastreamento correlacionado W3C (`traceparent`) integrado ao **Opik**, **Prometheus**, **Loki**, **Tempo** e **GlitchTip**, além do `telemetryBus` SSE no Admin Center (ADR-013 / ADR-019).

### 2.2 Limitação Estrutural Atual da Camada de IA
Hoje, todos os agentes em `ai-service/app/agents/` operam exclusivamente no paradigma **Request-Response Efêmero**:
- `supervisor.py` (Belisa Onboarding), `idea_refiner.py`, `search_specialist.py`, `curation.py`, `writer.py`;
- `methodology_reviewer.py` (Ficha Científica — Fase 10);
- `aiops/sre_supervisor.py` e especialistas MCP (K8s, Postgres/PgBouncer, Loki, Prometheus).

Nenhum deles possui capacidade de **permanecer logicamente ativo ao longo do tempo** (reagir autonomamente a eventos de domínio/alertas, sobreviver a reinícios durante pausas longas ou agendar *follow-ups* futuros sem consumir CPU/RAM na espera).

---

## 3. Matriz das 5 Lacunas Técnicas e de Produto Identificadas

| # | Módulo Afetado | Arquivo / Evidência Atual | Risco / Dor Atual | Ganho com Padrão *Always-On* |
| :- | :--- | :--- | :--- | :--- |
| **1** | **Belisa Onboarding & Chat** | `ai-service/app/api/v1/endpoints/chat.py` (L34: `MemorySaver()`) | Perda total de contexto em restart de container ou balanceamento multi-pod (HPA) no `/chat/resume`. | Persistência durável de checkpoints no PostgreSQL + serialização por `conversation_id`. |
| **2** | **Execuções Assíncronas SciAI** | `ai-service/app/api/v1/endpoints/runs.py` (L55-100) vs `sciai-contracts-spec.md` | Endpoints `/runs`, `/resume` e `/cancel` retornam status mockado; tabelas `AiRun`/`AiProposal` ausentes no Prisma. | Motor real de *Transactional Inbox -> Worker -> Outbox* concretizando a ADR-006. |
| **3** | **AIOps SRE Copilot (ADR-018)** | `ai-service/app/api/v1/endpoints/aiops.py` & `schema.prisma` (`AiopsIncident`) | Schema já prevê `PROMETHEUS_ALERT`/`LOKI_ERROR`, mas o agente só investiga se um humano abrir o chat e perguntar. | **SRE Sentinela 24/7:** diagnóstico RCA proativo em alertas + *Timer* pós-mitigação para validar cura. |
| **4** | **Gestão Científica (Fase 7)** | `docs/planning/ROADMAP.md` (Itens 7.2 a 7.4) & `sciai-chat-copilot-spec.md` | Artigos estagnados (>15 dias) ou parados em `WAITING_NIT` dependem de inspeção visual manual do coordenador. | **Guardião Consultivo de Ciclo de Vida:** *Timers Duráveis* por etapa com invalidação automática (`stage_generation`). |
| **5** | **Literature Intelligence (Fase 10)** | `ai-service/app/api/v1/endpoints/paper_analysis.py` (L42-50: `for req in requests`) | `/papers/analyze-batch` executa loop sequencial bloqueante na requisição HTTP; lote grande gera HTTP 504 e perde progresso parcial. | Fila idempotente por `DOI` processada em background com entrega incremental via Outbox/SSE ao React Flow. |

---

### 3.1. Lacuna 1 (Crítica): `MemorySaver` em RAM Quebrando Retomadas Multi-Pod na Belisa
Em `ai-service/app/api/v1/endpoints/chat.py`:
```python
chat_checkpointer = MemorySaver()
supervisor_graph = get_onboarding_supervisor(checkpointer=chat_checkpointer)
```
O fluxo de Onboarding utiliza `interrupt` (*Human-in-the-Loop*) para aguardar a seleção de artigos do arXiv e a confirmação do cronograma. Enquanto o autor lê os resumos (o que pode levar minutos ou horas), o checkpoint reside apenas no dicionário Python de um processo específico. Em produção com Kubernetes HPA (já suportado na Aba 6 do Admin Center), se a requisição `POST /chat/resume` cair em outra réplica do `ai-service`, a retomada falha por ausência de estado.

### 3.2. Lacuna 2: Contratos Assíncronos `/runs` (`AiRun` / `AiProposal`) Ainda em Stub
O documento [`sciai-contracts-spec.md`](../../specs/sciai-contracts-spec.md) especifica corretamente uma máquina de estados (`PENDING -> RUNNING -> WAITING -> COMPLETED / FAILED / CANCELLED`), porém `runs.py` ainda retorna apenas um objeto estático `CreateRunResponse` sem persistência ou fila de execução, e `schema.prisma` ainda não contém `AiRun` nem `AiProposal`.

### 3.3. Lacuna 3: AIOps Copilot SRE 100% Passivo Diante de Incidentes Reais
No `backend/prisma/schema.prisma`, a modelagem de `AiopsIncident` já nasceu preparada para eventos automáticos (`triggerSource: 'LOKI_ERROR' | 'PROMETHEUS_ALERT' | 'ADMIN_MANUAL'`). Entretanto, o `SRE Supervisor` hoje não é acionado quando um alerta estoura de madrugada:
- **Com arquitetura Always-On:** Um webhook do Alertmanager/GlitchTip deposita o evento na **Event Inbox** de `sci_aiops_db` (com deduplicação e *cooldown* por `serviceName` + `alertName` para conter tempestades de alertas). Um worker acorda o `SRE Supervisor`, coleta evidências MCP (Loki, Prometheus, K8s, PgBouncer) e persiste o `AiopsRcaReport` + `suggestedActions` prontos para aprovação *Human-in-the-Loop* do administrador. Após a aprovação humana da mitigação, o próprio agente agenda um **Timer Durável de 10 minutos** para reavaliar as métricas e confirmar se o incidente estabilizou.

### 3.4. Lacuna 4: Fase 7 do Roadmap sem Guardião Proativo de Prazos e Gatekeepers
Conforme a **ADR-008** e a seção 5 de [`sciai-chat-copilot-spec.md`](../../specs/sciai-chat-copilot-spec.md), **a IA jamais altera datas de etapas nem aprova gates institucionais (NIT/Congresso) autonomamente**. Contudo, atuar como **observador proativo consultivo** resolve diretamente a Fase 7 do Roadmap:
- Ao iniciar uma `ProjectStage` (ex.: *Etapa 3: Escrita* ou *Etapa 5: Parecer do NIT*), agenda-se um **Timer Durável** vinculado à geração daquela etapa (`stage_generation`).
- Quando faltarem $X$ dias para `plannedCompletionDate` (ou após 15 dias sem novos `DocumentSnapshot` / `Task` concluída), um **Wakeup Gate determinístico em SQL** verifica se o atraso persiste. Só se houver risco real o agente é acordado para redigir uma recomendação objetiva ao Coordenador/Autor via **Transactional Outbox**.

### 3.5. Lacuna 5: Análise Bibliográfica em Lote (`analyze-batch`) Síncrona e Bloqueante
Em `paper_analysis.py`, analisar 10 artigos em lote num `for` síncrono dentro da rota HTTP mantém o worker ocupado por vários minutos sem checkpoint intermediário. Ao migrar para **Event Inbox + Chave de Idempotência por `DOI`**, se 3 coautores submeterem o mesmo artigo, o LLM processa apenas 1 vez, salva cada `ScientificPaperAnalysis` individualmente à medida que termina e notifica o frontend via SSE.

---

## 4. Decisão de Tier Arquitetural para o SCIA (Por que Tier 1+ Vence)

Aplicando critérios estritos de engenharia distribuída ao contexto real do SCIA:

| Critério | Tier 1+: Postgres-Native + Redis Existente *(Recomendado)* | Tier 2: Kafka / RabbitMQ Externo | Tier 3: Cluster Temporal Dedicado |
| :--- | :--- | :--- | :--- |
| **Novos Contêineres na Infra** | **Zero** (usa PostgreSQL 16 + PgBouncer + Redis 7 já ativos) | +1 a +2 serviços pesados | +2 serviços (`temporal` + `temporal-ui`) |
| **Adequação ao Volume SCIA** | **Ideal** (dezenas a milhares de artigos e incidentes SRE) | Sobredimensionado (útil apenas acima de milhares evt/s) | Desnecessário no estágio atual |
| **Custo Operacional On-Premise** | **Mínimo** (mesmo backup, mesmo monitoramento ADR-013) | Alto (novo protocolo e observabilidade extra) | Médio/Alto (manutenção de schemas internos do Temporal) |
| **Garantias ACID & Fencing** | **100% Nativo** (mesmo padrão já dominado pelo time na ADR-007.1) | Exige coordenação Dual-Write com o banco | Nativo, porém introduz risco de *Dual-State* com LangGraph |

> [!IMPORTANT]
> **Veredito Arquitetural:** O SCIA **NÃO deve adicionar Kafka, RabbitMQ ou Temporal** neste momento. A combinação **Tier 1+ (Tabelas ACID de Inbox, Memória OCC, Timers e Outbox no PostgreSQL 16 + sinalização leve via Redis Pub/Sub / `telemetryBus` SSE já existentes)** entrega 100% da capacidade *Always-On* com **zero aumento de pegada de infraestrutura**. Caso no futuro a plataforma escale para dezenas de milhares de instituições simultâneas, o núcleo *stateless* dos agentes permitirá migrar o envelope operacional para Temporal (Tier 3) sem reescrever os grafos LangGraph.

---

## 5. Regras Críticas de Compatibilidade com PgBouncer (`:6543`) e Isolamento de Bases

Como o SCIA opera com **PgBouncer em `POOL_MODE: transaction`** (`DEFAULT_POOL_SIZE: 25` — ADR-015), qualquer implementação *Always-On* no `ai-service` e `backend` **DEVE** respeitar três invariantes técnicos:

1. **Padrão Estrito *Claim (1ms) -> Think Fora do Banco -> Commit (1ms)*:**
   É terminantemente proibido manter uma transação SQL aberta (`BEGIN ... COMMIT`) enquanto o `ai-service` aguarda chamadas HTTP para Gemini/OpenAI/Ollama ou APIs acadêmicas (arXiv com *throttle* de 3s). Caso contrário, 25 execuções simultâneas esgotarão o `DEFAULT_POOL_SIZE` do PgBouncer (`cl_waiting > 0`), degradando toda a plataforma.
2. **Proibição de *Session Advisory Locks* — Usar Lease em Coluna + OCC (`version`):**
   Em `POOL_MODE: transaction`, conexões físicas são devolvidas ao pool ao fim de cada transação, invalidando locks de sessão. A reserva de eventos na Inbox deve usar colunas explícitas (`status = 'PROCESSING'`, `locked_by`, `locked_until`) combinadas com `FOR UPDATE SKIP LOCKED` dentro da transação curta de *Claim*, e gravação final protegida por **Optimistic Concurrency Control (`WHERE version = expected_version`)**.
3. **Respeito ao Isolamento de *Blast Radius* (ADR-018):**
   - Fluxos *Always-On* acadêmicos (Belisa, `AiRun`, *Literature Batch*, Timers de Etapas) persistem em **`sci_latex_db`**.
   - Fluxos *Always-On* operacionais (SRE Sentinela, Alertas Prometheus/GlitchTip, Timers pós-mitigação) persistem isoladamente em **`sci_aiops_db`**.

---

## 6. Arquitetura Alvo Recomendada (*Target State*) e os 4 Escudos Obrigatórios

```mermaid
flowchart LR
    subgraph Gatilhos["Fontes de Eventos"]
        USR["Autor / Coordenador (REST/Chat)"]
        DOM["Eventos de Etapa / NIT (Fastify)"]
        ALT["Alertmanager / GlitchTip (AIOps)"]
        TMR["Poller Leve de Timers Vencidos"]
    end

    USR --> INB[("1. Transactional Inbox<br/>(PostgreSQL + idempotency_key)")]
    DOM --> INB
    ALT --> INB
    TMR --> INB

    INB -->|"Fase A: Claim 1ms<br/>(SKIP LOCKED)"| GATE{"2. Wakeup Gate<br/>(0 Tokens)"}
    GATE -->|"Timer Zumbi / Cooldown"| DESC["Descarta (SKIPPED_STALE)"]
    GATE -->|"Válido"| AGT["3. Fase B: Agente Stateless<br/>(LangGraph / MCP fora do DB)"]

    AGT -->|"Fase C: Commit 1ms<br/>(WHERE version = expected)"| MEM[("4. Memória + Guardrails<br/>+ Timers + Outbox ACID")]
    MEM -.->|"fire_at <= NOW()"| TMR
    MEM --> REL["5. Outbox Relay"]
    REL --> DEST["SSE Frontend / Notificações / Opik"]
```

### Os 4 Escudos Obrigatórios de Produção no SCIA
1. **Escudo 1 — Idempotência na Entrada (`idempotency_key UNIQUE`):** Impede reprocessamento de webhooks de alertas repetidos, cliques duplos em `/runs` e análises duplicadas do mesmo `DOI`.
2. **Escudo 2 — Guardrails Determinísticos Fora do Prompt + Opik:** Limite rígido em código para `max_followups_per_stage` (ex.: máximo 2 alertas proativos por etapa científica sem ação humana) e teto de tokens rastreado junto ao `OpikTracer`.
3. **Escudo 3 — Cadeado Matemático OCC (`version`):** Impede *Lost Updates* caso um autor interaja no chat exatamente no segundo em que um *timer* de acompanhamento dispara.
4. **Escudo 4 — Contador de Geração (`stage_generation`) contra Timers Zumbis:** Toda transição nas 6 etapas fixas do artigo (ou resolução manual de um `AiopsIncident`) incrementa `stage_generation`, garantindo que *timers* agendados na etapa anterior sejam descartados imediatamente no *Wakeup Gate* sem invocar o LLM.

---

## 7. Plano Incremental de Adoção Sugerido

Para capturar valor rápido sem impacto nas entregas em andamento:

- **Passo 1 (Fundação Durável do Chat — Rápido Alto Impacto):** Substituir `MemorySaver()` em `chat.py` pelo checkpointer PostgreSQL (`langgraph-checkpoint-postgres` configurado para compatibilidade com PgBouncer), garantindo sobrevivência a restarts e suporte real a múltiplas réplicas no Kubernetes.
- **Passo 2 (Concretização de `AiRun` + Batch de Literatura — Fase 6/10):** Adicionar `AiRun`, `AiProposal`, `AiTimer` e `AiOutbox` ao `schema.prisma`, implementar o padrão *Claim-Think-Commit* em `runs.py` e migrar `/papers/analyze-batch` para execução assíncrona resiliente por `DOI`.
- **Passo 3 (AIOps SRE Sentinela — Evolução ADR-018):** Criar webhook receptor de alertas em `sci_aiops_db` com *cooldown* de 15 minutos por serviço, acionando o `SRE Supervisor` em background para pré-gerar laudos RCA e agendar verificação pós-mitigação.
- **Passo 4 (Guardião Consultivo de Prazos — Apoio à Fase 7):** Conectar eventos de início/mudança das 6 etapas fixas (`ProjectStage`) a *timers* consultivos com `stage_generation`, alimentando automaticamente os semáforos de risco do painel de Coordenadores e Gerentes.
