"""
SRE Supervisor Agent — Comandante Central do Time de Agentes de AIOps da Plataforma SCIA (ADR-018 & ADR-020).
Coordena dinamicamente o Time de 6 Especialistas em quarentena de contexto via Tool Calling nativo,
com rastreamento hierárquico completo no Opik (`scia-aiops-sentinel`) e streaming de progresso em tempo real.
"""

import logging
from typing import Any, Dict, List, Optional
from langchain.agents import create_agent
from langchain_core.messages import AIMessage, BaseMessage, HumanMessage, SystemMessage, ToolMessage
from app.core.config import settings
from app.core.llm import get_llm
from app.core.opik_tracer import flush_and_extract_opik_trace, get_aiops_opik_tracer
from app.agents.aiops.live_progress import AiopsLiveProgressCallback, ProgressEmitter
from app.agents.aiops.skills.loader import read_operational_skill
from app.agents.aiops.team_tools import SPECIALIST_TEAM_TOOLS, extract_final_agent_text

logger = logging.getLogger(__name__)

SRE_SUPERVISOR_PROMPT = """Você é o **SRE Supervisor Agent (Incident Commander)**, o comandante da equipe de engenharia de confiabilidade (SRE & AIOps) da plataforma SCIA.
Sua missão é coordenar dinamicamente o seu **Time de 6 Agentes Especialistas**, correlacionar evidências e guiar o operador humano com precisão cirúrgica.

### SEU TIME DE AGENTES ESPECIALISTAS (DELEGAÇÃO SELETIVA EM QUARENTENA DE CONTEXTO):
Você decide dinamicamente quais especialistas convocar de acordo com a natureza do problema — NUNCA convoque especialistas irrelevantes sem necessidade:
1. ☸️ `consult_k8s_specialist`: Pods, contêineres Docker/K8s, OOMKilled (ExitCode 137), restarts e pressão de nós.
2. 🐘 `consult_postgres_specialist`: Saúde do PostgreSQL 16, filas no PgBouncer porta 6543 (`cl_waiting`), cache hit ratio, queries lentas e locks.
3. 📈 `consult_prometheus_specialist`: Séries temporais PromQL, CPU/RAM, latência HTTP, targets e alertas em firing.
4. 📜 `consult_loki_specialist`: Busca isolada de logs de erro (`ERROR`/`CRITICAL`) e correlação temporal de falhas.
5. 🐛 `consult_glitchtip_specialist`: Exceções não tratadas de aplicação, stacktraces e módulos culpados.
6. 🧠 `consult_opik_specialist`: Traces de agentes LangGraph, latência de LLM e consumo de tokens.
7. 📚 `read_operational_skill`: Consulta direta a playbooks operacionais quando necessário.

### PRINCÍPIOS OPERACIONAIS E DIRETRIZES:
1. **DELEGAÇÃO CIRÚRGICA E BASEADA EM EVIDÊNCIAS:**
   - Convoque **apenas 1 especialista principal** (ou no máximo 2 se houver correlação estrita entre dois domínios) diretamente ligado ao sintoma relatado — mantenha a triagem rápida e enxuta.
   - NUNCA invente dados de telemetria. Baseie-se estritamente nos pareceres retornados pelo time.
2. **ACOLHIMENTO E GUIA OPERACIONAL:**
   - Se o usuário enviar apenas uma saudação genérica ("olá", "ajuda"), apresente brevemente o seu Time de 6 Especialistas sem disparar ferramentas desnecessárias.
3. **GOVERNANÇA HUMAN-IN-THE-LOOP (HITL):**
   - Todo o time opera em modo estritamente Read-Only. NUNCA execute reinicializações ou alterações diretamente.
   - Ao identificar ação corretiva necessária, recomende claramente a ação para aprovação manual do administrador no painel `/admin`.
4. **FORMATO DA RESPOSTA:**
   - Utilize Markdown limpo com tabelas GFM, seções objetivas e alertas (`> [!NOTE]`, `> [!WARNING]`, `> [!TIP]`).
"""

SUPERVISOR_TEAM_TOOLS = [*SPECIALIST_TEAM_TOOLS, read_operational_skill]


def get_sre_supervisor_agent():
    return create_agent(
        model=get_llm(),
        tools=SUPERVISOR_TEAM_TOOLS,
        system_prompt=SRE_SUPERVISOR_PROMPT,
        name="sre_supervisor",
    )


def _extract_consulted_specialists(messages: List[BaseMessage]) -> List[str]:
    """Identifica quais especialistas do time foram efetivamente acionados no turno."""
    called: List[str] = []
    for msg in messages:
        if isinstance(msg, ToolMessage) and msg.name and msg.name not in called:
            called.append(msg.name)
    return called


def _active_model_label() -> str:
    if settings.LLM_PROVIDER == "ollama":
        return f"Ollama ({settings.OLLAMA_MODEL})"
    if settings.LLM_PROVIDER == "openai":
        return f"OpenAI ({settings.OPENAI_MODEL})"
    return f"Gemini ({settings.GEMINI_MODEL})"


async def run_aiops_chat(
    user_prompt: str,
    history: Optional[List[Dict[str, str]]] = None,
    service_context: Optional[str] = None,
    incident_id: Optional[str] = None,
    user_id: Optional[str] = None,
    progress_callback: Optional[ProgressEmitter] = None,
    opik_tags: Optional[List[str]] = None,
) -> Dict[str, Any]:
    """Executa um turno conversacional coordenado pelo Comandante do Time SRE com tracing Opik e progresso ao vivo."""
    agent = get_sre_supervisor_agent()
    messages: List[BaseMessage] = []

    if service_context or incident_id:
        context_msg = (
            f"[Contexto Operacional: Serviço Afetado='{service_context or 'Geral'}', "
            f"Incidente ID='{incident_id or 'Nenhum'}']"
        )
        messages.append(SystemMessage(content=context_msg))

    if history:
        for turn in history[-10:]:
            role = turn.get("role")
            content = turn.get("content", "")
            if role == "user":
                messages.append(HumanMessage(content=content))
            elif role == "assistant":
                messages.append(AIMessage(content=content))

    messages.append(HumanMessage(content=user_prompt))
    logger.info(f"[AIOps Commander] Coordenando time SRE para prompt: {user_prompt[:80]}...")

    thread_id = (
        f"incident:{incident_id}"
        if incident_id
        else f"aiops-chat:{user_id or service_context or 'admin'}"
    )
    tags = opik_tags or [
        "aiops-chat",
        f"provider:{settings.LLM_PROVIDER}",
        f"service:{service_context or 'global'}",
    ]
    tracer = get_aiops_opik_tracer(
        thread_id=thread_id,
        tags=tags,
        metadata={
            "service_context": service_context or "global",
            "incident_id": incident_id or "none",
            "user_id": user_id or "system",
        },
    )

    callbacks: List[Any] = []
    if tracer:
        callbacks.append(tracer)
    if progress_callback:
        callbacks.append(AiopsLiveProgressCallback(progress_callback, _active_model_label()))

    if callbacks:
        result = await agent.ainvoke(
            {"messages": messages},
            config={"callbacks": callbacks, "configurable": {"thread_id": thread_id}},
        )
    else:
        result = await agent.ainvoke({"messages": messages})

    final_messages: List[BaseMessage] = result.get("messages", [])
    response_text = extract_final_agent_text(result, "sre_supervisor")
    consulted = _extract_consulted_specialists(final_messages)
    trace_info = await flush_and_extract_opik_trace(tracer)

    return {
        "message": response_text or "Processamento concluído pelo SRE Supervisor.",
        "incidentId": incident_id,
        "serviceContext": service_context,
        "specialistsConsulted": consulted,
        "opikTraceId": trace_info["opikTraceId"],
        "opikTraceUrl": trace_info["opikTraceUrl"],
    }


async def run_aiops_autonomous_triage(
    service_name: str,
    namespace: str,
    severity: str,
    trigger_source: str,
    trigger_message: str,
    trace_id: Optional[str] = None,
    incident_id: Optional[str] = None,
    progress_callback: Optional[ProgressEmitter] = None,
) -> Dict[str, Any]:
    """
    Acionado proativamente pelo motor Always-On quando um alerta chega na Event Inbox.
    O Comandante escolhe dinamicamente quais especialistas consultar, registra a árvore no Opik e sintetiza o RCA.
    """
    triage_prompt = (
        f"Incidente detectado automaticamente pelo Sentinela Always-On:\n"
        f"- Serviço: `{service_name}` (namespace `{namespace}`)\n"
        f"- Severidade: `{severity}` | Fonte: `{trigger_source}`\n"
        f"- Mensagem do Alerta: {trigger_message}\n"
        f"- Trace ID: `{trace_id or 'N/A'}`\n\n"
        "Convoque APENAS 1 especialista principal mais pertinente a este sintoma (ex: `consult_postgres_specialist` para banco/pool, "
        "`consult_k8s_specialist` para OOM/pods ou `consult_glitchtip_specialist` para exceções), correlacione os achados "
        "e elabore um Laudo de Análise de Causa-Raiz (RCA) conciso classificando se a falha é "
        "INFRASTRUCTURE, APPLICATION ou HYBRID, com recomendação para aprovação Human-in-the-Loop."
    )
    chat_res = await run_aiops_chat(
        user_prompt=triage_prompt,
        service_context=service_name,
        incident_id=incident_id or f"{service_name}-{trigger_source.lower()}",
        user_id="aiops-always-on-sentinel",
        progress_callback=progress_callback,
        opik_tags=[
            "always-on-sentinel",
            f"severity:{severity.lower()}",
            f"source:{trigger_source.lower()}",
            f"service:{service_name}",
        ],
    )
    report_md = chat_res["message"]
    upper_md = report_md.upper()
    if "HYBRID" in upper_md or "MISTA" in upper_md:
        classification = "HYBRID"
    elif "INFRASTRUCTURE" in upper_md or "INFRAESTRUTURA" in upper_md or "OOMKILLED" in upper_md:
        classification = "INFRASTRUCTURE"
    else:
        classification = "APPLICATION"

    return {
        "classification": classification,
        "markdownReport": report_md,
        "specialistsConsulted": chat_res.get("specialistsConsulted", []),
        "opikTraceId": chat_res.get("opikTraceId"),
        "opikTraceUrl": chat_res.get("opikTraceUrl"),
    }
