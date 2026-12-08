# ADR-020: Evolução do AIOps Copilot para Arquitetura "Always-On", Time Hierárquico de Especialistas, LLM Local e Rastreabilidade Opik

- **Status:** Aceita e Implementada (`feature/aiops-always-on-agent-team`)
- **Data:** 07 de Dezembro de 2026
- **Decisores:** Arquitetura SCIA
- **Relacionada a:** [ADR-012](adr-012-m2m-security-evolution.md), [ADR-013](adr-013-observabilidade-on-premise-licenca-zero.md), [ADR-014](adr-014-painel-admin-saude-e-metricas-aplicacao.md), [ADR-015](adr-015-postgresql-scalability-ha-pgbouncer-and-read-replicas.md), [ADR-018](adr-018-aiops-copilot-mcp-root-cause-analysis-admin-center.md)

---

## 1. Contexto e Problema

Na implementação inicial da [ADR-018](adr-018-aiops-copilot-mcp-root-cause-analysis-admin-center.md), o subsistema de AIOps operava de forma puramente reativa ao clique humano no painel `/admin`, concentrando diretamente todas as ferramentas de telemetria num único contexto de LLM e sem rastreabilidade visual de execução em tempo real ou histórico dedicado das gavetas operacionais.

Isso deixava quatro lacunas operacionais importantes:
1. **Ausência de Sentinela Contínua e Validação Pós-Mitigação:** Anomalias ocorridas fora do horário comercial não tinham diagnóstico RCA pré-computado, e ações mitigadoras aprovadas pelo administrador (`MITIGATED`) não eram reavaliadas automaticamente minutos depois para confirmar a cura (`RESOLVED`).
2. **Poluição de Contexto no Supervisor Único:** Consultas diretas de logs extensos (Loki) ou métricas brutas (Prometheus) no contexto do supervisor principal elevam o consumo de tokens, diluem a atenção do modelo e inviabilizam execução rápida em GPUs locais de menor VRAM.
3. **Execução "Caixa-Preta" durante Ciclos Locais:** Durante triagens com modelos locais via Ollama (`qwen3.5:4b`), uma chamada HTTP síncrona deixava o administrador sem visibilidade de qual especialista ou ferramenta MCP estava em execução.
4. **Ausência de Central Histórica Auditável e Correlata ao Opik:** Faltava uma visão histórica consolidada (`GenericDataGrid` + Dossiê Cronológico ACID + Log Bruto de Escudos) vinculada diretamente à árvore hierárquica de *spans* e *threads* no Opik.

---

## 2. Decisão Arquitetural

Evoluir o subsistema isolado de AIOps para uma arquitetura **Tier 1 Postgres-Native "Always-On"** aliada a um **Time Hierárquico de 6 Agentes Especialistas em Quarentena de Contexto**, **LLM Local Padrão (`qwen3.5:4b` via Ollama)**, **Streaming SSE de Etapas em Tempo Real**, **Central Dedicada `8. AIOps & Incidentes`** e **Rastreamento Hierárquico no Opik (`scia-aiops-sentinel`)**:

### 2.1. Time Hierárquico de Especialistas em Quarentena de Contexto (`ai-service/app/agents/aiops/`)
- O **`sre_supervisor`** atua exclusivamente como **Comandante de Incidente**, praticando delegação cirúrgica (acionando o especialista principal pertinente ao sintoma, ou no máximo dois quando há correlação entre domínios).
- Os 6 especialistas (`postgres_specialist`, `k8s_specialist`, `prometheus_specialist`, `loki_specialist`, `glitchtip_specialist`, `opik_specialist`) são expostos ao supervisor como **Subagent Tools assíncronas em quarentena de contexto** (`team_tools.py`): cada especialista executa suas ferramentas MCP em memória isolada e devolve ao comandante apenas um parecer técnico sintético (máximo 12 linhas), propagando o `RunnableConfig` para aninhar *callbacks* de observabilidade.

### 2.2. LLM Local Padrão Otimizada para Hardware Local (`Ollama qwen3.5:4b`)
- Configurado `LLM_PROVIDER=ollama` como padrão local com `OLLAMA_MODEL=qwen3.5:4b`, `OLLAMA_REASONING=False` (eliminando latência extra de cadeia `<think>` antes de *tool calls*) e `OLLAMA_NUM_CTX=4096` (viabilizado pela quarentena de contexto para caber em GPUs locais de 4 GB de VRAM).
- Em desenvolvimento Docker no Linux, `ai-service` opera com `network_mode: host` para acessar o daemon Ollama em loopback (`127.0.0.1:11434`) e o PostgreSQL/PgBouncer local sem alterações no `systemd` do host.

### 2.3. Motor Always-On com Duplo Gatilho e 4 Escudos (`backend` + Prisma)
1. **Gatilho Duplo de Entrada (Zero LLM na Vigília) + Simulador Integrado:**
   - **Webhook M2M (`POST /api/v1/admin/aiops/alerts/webhook`):** Recebe alertas externos do Prometheus Alertmanager / GlitchTip autenticados por `X-Internal-Service-Key`.
   - **Porteiro Passivo (`pollPassiveTelemetryAnomalies`):** Verifica periodicamente em código determinístico (zero custo de LLM) anomalias críticas nos coletores MCP (`OOMKilled` ou exceções recorrentes).
   - **Simulador Administrativo (`POST /api/v1/admin/aiops/sentinel/simulate`):** Permite injetar cenários controlados e validar os escudos com 1 clique diretamente pelo Admin Center.
2. **As 4 Gavetas ACID e os 4 Escudos:**
   - **`AiopsEventInbox` (Escudo 1 — Idempotência + Cooldown):** Deduplicação estrita por `idempotencyKey` e janela de *cooldown* de 15 minutos por serviço ativo para absorver tempestades de alertas, registrando as interceptações no ledger de auditoria dos escudos.
   - **`AiopsIncident` estendido com `version` (Escudo 3 — OCC) e `stageGeneration` (Escudo 4 — Epoch Guard):** Controle de concorrência otimista (`WHERE id = :id AND version = :expectedVersion`) e descarte imediato de *timers zumbis* com zero custo de LLM caso o incidente já tenha avançado de geração.
   - **`AiopsTimer` + Guardrail `followupsInStage` (Escudo 2):** Ao aprovar uma ação humana em `/actions/execute`, o incidente avança para `MITIGATED` (`stageGeneration + 1`) e agenda automaticamente um timer durável de **10 minutos** (`POST_MITIGATION_CHECK`, limitado a no máximo 2 reverificações por etapa) para validar a recuperação e transicionar autonomamente para `RESOLVED`.
   - **`AiopsOutbox`:** Entrega transacional e idempotente de eventos operacionais ao `telemetryBus` SSE do Admin Center.
3. **Compatibilidade Estrita com PgBouncer (`:6543` — ADR-015):**
   - Uso obrigatório do ciclo **Claim (1ms) -> Think fora do banco -> Commit (1ms)** com *lease* por coluna (`status = 'PROCESSING'`, `lockedUntil`), sem *session advisory locks*.

### 2.4. Streaming SSE de Etapas em Tempo Real, Central `8. AIOps & Incidentes` e Opik Tracing
- **Telemetria em Tempo Real (SSE):** `AiopsLiveProgressCallback` (`live_progress.py`) resolve por árvore de `parent_run_id` o agente ativo e transmite via `POST /internal/v1/aiops/triage/stream` -> `POST /api/v1/admin/aiops/sentinel/tick/stream` cada etapa do ciclo (`PASSIVE_SCAN`, `INBOX_CLAIMED`, `AGENT_THINKING`, `SPECIALIST_DELEGATED`, `MCP_TOOL_CALL`, `MCP_TOOL_COMPLETED`, `ACID_COMMIT`) ao console ao vivo do `AIOpsAlwaysOnCard.tsx`.
- **Central Visual e Histórico Auditável (`AIOpsSentinelTab.tsx` + `AIOpsIncidentDossierModal.tsx`):** Aba dedicada **`8. AIOps & Incidentes`** na barra lateral do `/admin` (com atalho compacto preservado na aba `3. Infraestrutura`), contendo `GenericDataGrid` de incidentes com filtros sincronizados na URL (`useTableFilters`), Modal de Dossiê com Laudo RCA + Linha do Tempo ACID (`Inbox`, `Timers`, `AuditLogs`), replay conversacional no `AIOpsChatDrawer` e sub-aba para auditoria do **Log Bruto das Gavetas ACID & Escudos** (`GET /api/v1/admin/aiops/sentinel/ledger`).
- **Observabilidade LLMOps Dedicada no Opik (`scia-aiops-sentinel`):** `get_aiops_opik_tracer` (`opik_tracer.py`) registra toda a árvore aninhada (`Supervisor -> Subagent Tool -> Especialista -> Ferramentas MCP`) em projeto próprio no Opik, agrupando turnos por `thread_id` e devolvendo `opikTraceId` / `opikTraceUrl` clicáveis no Card, na DataGrid, no Dossiê e no Chat.

---

## 3. Consequências

### Positivas
- Transparência operacional total em tempo real (SSE) e pós-incidente (DataGrid + Dossiê ACID + árvore de *spans* no Opik).
- Economia drástica de tokens e viabilidade em GPU local de 4 GB graças à vigília determinística Zero-LLM, aos 4 escudos e à quarentena de contexto (`OLLAMA_NUM_CTX=4096`).
- Ciclo fechado de engenharia de confiabilidade (`OPEN -> INVESTIGATING -> MITIGATED -> RESOLVED`) mantendo 100% da governança *Human-in-the-Loop* para ações mutáveis e zero brokers extras na infraestrutura.

### Cuidados Operacionais
- O loop em background do `AiopsSentinelService` permanece desativado em testes unitários (`NODE_ENV === 'test'`), e a integração com o servidor Opik opera em modo *fail-open* com *flush* assíncrono não bloqueante para jamais impedir um diagnóstico crítico de RCA caso o coletor de observabilidade sofra indisponibilidade.
