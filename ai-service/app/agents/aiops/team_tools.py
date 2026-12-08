"""
Ferramentas de Delegação para o Time de Especialistas SRE (Quarentena de Contexto — ADR-020).

Cada função abaixo encapsula um Agente Especialista em uma sessão efêmera isolada:
os payloads extensos de logs (Loki), séries temporais (Prometheus) e dumps de conexões
(PostgreSQL/PgBouncer) permanecem restritos ao especialista, retornando apenas o parecer
sintético ao Comandante (`sre_supervisor`), mas propagando o `RunnableConfig` para aninhar
os spans de observabilidade no Opik e no feed SSE em tempo real.
"""

from typing import Any, Callable, Optional
from langchain_core.messages import AIMessage, HumanMessage
from langchain_core.runnables import RunnableConfig
from langchain_core.tools import tool

from app.agents.aiops.specialists.glitchtip_specialist import get_glitchtip_specialist_agent
from app.agents.aiops.specialists.k8s_specialist import get_k8s_specialist_agent
from app.agents.aiops.specialists.loki_specialist import get_loki_specialist_agent
from app.agents.aiops.specialists.opik_specialist import get_opik_specialist_agent
from app.agents.aiops.specialists.postgres_specialist import get_postgres_specialist_agent
from app.agents.aiops.specialists.prometheus_specialist import get_prometheus_specialist_agent


def extract_final_agent_text(result: dict[str, Any], fallback_label: str) -> str:
    """Extrai de forma segura o texto da última resposta AIMessage final (sem tool_calls pendentes)."""
    messages = result.get("messages", [])
    for require_no_tools in (True, False):
        for msg in reversed(messages):
            if not isinstance(msg, AIMessage) or not msg.content:
                continue
            if require_no_tools and getattr(msg, "tool_calls", None):
                continue
            if isinstance(msg.content, list):
                parts: list[str] = []
                for item in msg.content:
                    if isinstance(item, dict) and "text" in item:
                        parts.append(str(item["text"]))
                    elif isinstance(item, str):
                        parts.append(item)
                text = "\n".join(parts).strip()
                if text:
                    return text
            elif isinstance(msg.content, str) and msg.content.strip():
                return msg.content
            else:
                text = str(msg.content).strip()
                if text:
                    return text
    return f"Investigação concluída pelo especialista {fallback_label} sem anomalias adicionais."


async def _invoke_isolated_specialist(
    factory: Callable[[], Any],
    specialist_label: str,
    investigation_query: str,
    config: Optional[RunnableConfig] = None,
) -> str:
    """Instancia e executa o especialista em memória isolada (quarentena de contexto), propagando callbacks de tracing."""
    specialist_agent = factory()
    prompt = (
        f"{investigation_query}\n\n"
        "Instrução de quarentena de contexto: retorne um parecer técnico objetivo (máximo 12 linhas) "
        "contendo apenas os fatos relevantes, métricas/contagens chave e conclusão sobre este pilar."
    )
    payload = {"messages": [HumanMessage(content=prompt)]}
    if config and config.get("callbacks"):
        result = await specialist_agent.ainvoke(payload, config=config)
    else:
        result = await specialist_agent.ainvoke(payload)
    return extract_final_agent_text(result, specialist_label)


@tool
async def consult_k8s_specialist(investigation_query: str, config: RunnableConfig) -> str:
    """Aciona o Especialista em Kubernetes e Contêineres para investigar pods, nós, OOMKilled (ExitCode 137), restarts e pressão de recursos."""
    return await _invoke_isolated_specialist(
        get_k8s_specialist_agent,
        "k8s_specialist",
        investigation_query,
        config=config,
    )


@tool
async def consult_postgres_specialist(investigation_query: str, config: RunnableConfig) -> str:
    """Aciona o Especialista em PostgreSQL 16 e PgBouncer (:6543) para auditar pools (cl_waiting), cache hit ratio, queries lentas e locks."""
    return await _invoke_isolated_specialist(
        get_postgres_specialist_agent,
        "postgres_specialist",
        investigation_query,
        config=config,
    )


@tool
async def consult_prometheus_specialist(investigation_query: str, config: RunnableConfig) -> str:
    """Aciona o Especialista em Prometheus para consultar métricas PromQL, targets down, saturação de CPU/memória e alertas ativos."""
    return await _invoke_isolated_specialist(
        get_prometheus_specialist_agent,
        "prometheus_specialist",
        investigation_query,
        config=config,
    )


@tool
async def consult_loki_specialist(investigation_query: str, config: RunnableConfig) -> str:
    """Aciona o Especialista em Loki Logs para varrer logs de erro (ERROR/CRITICAL/5xx) em janela temporal isolada e retornar apenas o resumo."""
    return await _invoke_isolated_specialist(
        get_loki_specialist_agent,
        "loki_specialist",
        investigation_query,
        config=config,
    )


@tool
async def consult_glitchtip_specialist(investigation_query: str, config: RunnableConfig) -> str:
    """Aciona o Especialista em GlitchTip para levantar exceções não tratadas de aplicação, frequência e arquivos culpados (culprits)."""
    return await _invoke_isolated_specialist(
        get_glitchtip_specialist_agent,
        "glitchtip_specialist",
        investigation_query,
        config=config,
    )


@tool
async def consult_opik_specialist(investigation_query: str, config: RunnableConfig) -> str:
    """Aciona o Especialista em Opik LLMOps para inspecionar traces de agentes LangGraph, latência de inferência e erros/custos de LLM."""
    return await _invoke_isolated_specialist(
        get_opik_specialist_agent,
        "opik_specialist",
        investigation_query,
        config=config,
    )


SPECIALIST_TEAM_TOOLS = [
    consult_k8s_specialist,
    consult_postgres_specialist,
    consult_prometheus_specialist,
    consult_loki_specialist,
    consult_glitchtip_specialist,
    consult_opik_specialist,
]
