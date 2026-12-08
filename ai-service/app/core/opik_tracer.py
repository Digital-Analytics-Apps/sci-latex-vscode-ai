import asyncio
import logging
import os
from typing import Any, Dict, List, Optional
from app.core.config import settings

logger = logging.getLogger(__name__)


def _configure_opik_env() -> bool:
    if not settings.OPIK_URL_OVERRIDE:
        return False

    os.environ["OPIK_URL_OVERRIDE"] = settings.OPIK_URL_OVERRIDE
    if settings.OPIK_WORKSPACE:
        os.environ["OPIK_WORKSPACE"] = settings.OPIK_WORKSPACE
    return True


def get_correlated_opik_tracer(
    conversation_id: str,
    article_id: Optional[str] = None,
    otel_trace_id: Optional[str] = None,
) -> Optional[Any]:
    """
    Retorna uma instância de OpikTracer (LangChain / LangGraph) correlacionada com o W3C Trace Context.
    Se OPIK_URL_OVERRIDE estiver configurado, inicializa o tracer e propaga erros reais caso ocorram,
    sem mascarar problemas de conectividade, schema ou autenticação com fallbacks silenciosos.
    """
    if not _configure_opik_env():
        return None

    try:
        from opik.integrations.langchain import OpikTracer
    except ImportError as exc:
        raise ImportError(
            "OPIK_URL_OVERRIDE está configurado, mas o pacote 'opik' não está instalado no ambiente."
        ) from exc

    try:
        return OpikTracer(
            project_name=settings.OPIK_PROJECT_NAME,
            thread_id=conversation_id,
            metadata={
                "otel_trace_id": otel_trace_id or "unknown",
                "conversation_id": conversation_id,
                "article_id": article_id or "n/a",
            },
        )
    except Exception as exc:
        logger.error(f"[Opik] Erro ao instanciar OpikTracer: {exc}")
        raise RuntimeError(f"Falha ao conectar ou inicializar o OpikTracer: {str(exc)}") from exc


def get_aiops_opik_tracer(
    thread_id: str,
    tags: Optional[List[str]] = None,
    metadata: Optional[Dict[str, Any]] = None,
) -> Optional[Any]:
    """
    Instancia o OpikTracer dedicado ao Sentinela AIOps Always-On & Time de Especialistas SRE
    (projeto dedicado `scia-aiops-sentinel` com agrupamento de sessão via `thread_id`).
    Opera em modo fail-open caso o servidor Opik esteja indisponível para jamais bloquear um RCA crítico.
    """
    if not _configure_opik_env():
        return None

    try:
        from opik.integrations.langchain import OpikTracer

        return OpikTracer(
            project_name=settings.OPIK_AIOPS_PROJECT_NAME,
            thread_id=thread_id,
            tags=tags or ["aiops", "always-on"],
            metadata={
                **(metadata or {}),
                "llm_provider": settings.LLM_PROVIDER,
                "llm_model": (
                    settings.OLLAMA_MODEL
                    if settings.LLM_PROVIDER == "ollama"
                    else settings.GEMINI_MODEL
                ),
            },
        )
    except Exception as exc:
        logger.warning(f"[Opik AIOps] Tracer indisponível (fail-open): {exc}")
        return None


async def flush_and_extract_opik_trace(tracer: Any) -> Dict[str, Optional[str]]:
    """
    Descarrega o buffer do OpikTracer sem bloquear o event loop e extrai o ID e URL clicável do trace raiz.
    """
    if not tracer:
        return {"opikTraceId": None, "opikTraceUrl": None}

    if hasattr(tracer, "flush"):
        try:
            await asyncio.wait_for(asyncio.to_thread(tracer.flush), timeout=15.0)
        except Exception as flush_err:
            logger.warning(f"[Opik AIOps] Falha no flush assíncrono (fail-open): {flush_err}")

    try:
        traces = tracer.created_traces() if hasattr(tracer, "created_traces") else []
        if not traces:
            return {"opikTraceId": None, "opikTraceUrl": None}

        trace_id = str(traces[0].id)
        from opik.url_helpers import get_project_url_by_trace_id

        trace_url = get_project_url_by_trace_id(
            trace_id=trace_id,
            url_override=settings.OPIK_PUBLIC_URL_OVERRIDE,
        )
        return {
            "opikTraceId": trace_id,
            "opikTraceUrl": trace_url,
        }
    except Exception as exc:
        logger.warning(f"[Opik AIOps] Não foi possível extrair URL do trace: {exc}")
        return {"opikTraceId": None, "opikTraceUrl": None}
