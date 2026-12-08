"""
Callback assíncrono LangChain para telemetria em tempo real (SSE) do Time de Especialistas SRE.
Captura cada raciocínio de LLM, delegação de especialista em quarentena de contexto e chamada de ferramenta MCP,
resolvendo o especialista exato por árvore de `parent_run_id` mesmo em execuções paralelas.
"""

import time
from datetime import datetime, timezone
from typing import Any, Awaitable, Callable, Dict, List, Optional
from uuid import UUID
from langchain_core.callbacks import AsyncCallbackHandler

ProgressEmitter = Callable[[Dict[str, Any]], Awaitable[None]]

SPECIALIST_DISPLAY_LABELS: Dict[str, str] = {
    "consult_k8s_specialist": "Especialista Kubernetes & Containers",
    "consult_postgres_specialist": "Especialista PostgreSQL 16 & PgBouncer",
    "consult_prometheus_specialist": "Especialista Prometheus (Métricas)",
    "consult_loki_specialist": "Especialista Loki (Logs)",
    "consult_glitchtip_specialist": "Especialista GlitchTip (Exceções)",
    "consult_opik_specialist": "Especialista Opik (LLMOps)",
}


class AiopsLiveProgressCallback(AsyncCallbackHandler):
    """Emite eventos estruturados de progresso em tempo real para o painel Always-On."""

    def __init__(self, emit: ProgressEmitter, model_label: str) -> None:
        super().__init__()
        self._emit = emit
        self._model_label = model_label
        self._run_starts: Dict[str, float] = {}
        self._run_tool_names: Dict[str, str] = {}
        self._parent_run: Dict[str, str] = {}
        self._specialist_by_run: Dict[str, str] = {}

    def _register_parent(self, run_id: UUID, parent_run_id: Optional[UUID]) -> str:
        run_key = str(run_id)
        if parent_run_id is not None:
            self._parent_run[run_key] = str(parent_run_id)
        return run_key

    def _resolve_actor(self, run_id: Optional[UUID]) -> str:
        cursor = str(run_id) if run_id is not None else None
        visited = set()
        while cursor and cursor not in visited:
            visited.add(cursor)
            if cursor in self._specialist_by_run:
                return self._specialist_by_run[cursor]
            cursor = self._parent_run.get(cursor)
        return "Comandante SRE (Supervisor)"

    async def on_chain_start(
        self,
        serialized: Dict[str, Any],
        inputs: Dict[str, Any],
        *,
        run_id: UUID,
        parent_run_id: Optional[UUID] = None,
        **kwargs: Any,
    ) -> None:
        self._register_parent(run_id, parent_run_id)

    async def on_chat_model_start(
        self,
        serialized: Dict[str, Any],
        messages: List[List[Any]],
        *,
        run_id: UUID,
        parent_run_id: Optional[UUID] = None,
        **kwargs: Any,
    ) -> None:
        self._register_parent(run_id, parent_run_id)
        actor = self._resolve_actor(run_id)
        await self._emit(
            {
                "phase": "AGENT_THINKING",
                "actor": actor,
                "toolName": None,
                "message": f"{actor} raciocinando no modelo {self._model_label}...",
                "timestamp": datetime.now(timezone.utc).isoformat(),
            }
        )

    async def on_tool_start(
        self,
        serialized: Dict[str, Any],
        input_str: str,
        *,
        run_id: UUID,
        parent_run_id: Optional[UUID] = None,
        inputs: Optional[Dict[str, Any]] = None,
        **kwargs: Any,
    ) -> None:
        run_key = self._register_parent(run_id, parent_run_id)
        tool_name = str(serialized.get("name") or kwargs.get("name") or "mcp_tool")
        self._run_starts[run_key] = time.monotonic()
        self._run_tool_names[run_key] = tool_name

        if tool_name in SPECIALIST_DISPLAY_LABELS:
            spec_label = SPECIALIST_DISPLAY_LABELS[tool_name]
            self._specialist_by_run[run_key] = spec_label
            query_preview = ""
            if isinstance(inputs, dict) and inputs.get("investigation_query"):
                query_preview = f" — \"{str(inputs['investigation_query'])[:90]}\""
            await self._emit(
                {
                    "phase": "SPECIALIST_DELEGATED",
                    "actor": spec_label,
                    "toolName": tool_name,
                    "message": f"Delegando investigação em quarentena para {spec_label}{query_preview}",
                    "timestamp": datetime.now(timezone.utc).isoformat(),
                }
            )
        else:
            actor = self._resolve_actor(run_id)
            await self._emit(
                {
                    "phase": "MCP_TOOL_CALL",
                    "actor": actor,
                    "toolName": tool_name,
                    "message": f"{actor} executando ferramenta `{tool_name}`...",
                    "timestamp": datetime.now(timezone.utc).isoformat(),
                }
            )

    async def on_tool_end(
        self,
        output: Any,
        *,
        run_id: UUID,
        parent_run_id: Optional[UUID] = None,
        **kwargs: Any,
    ) -> None:
        run_key = str(run_id)
        started = self._run_starts.pop(run_key, None)
        tool_name = self._run_tool_names.pop(run_key, "mcp_tool")
        duration_ms = int((time.monotonic() - started) * 1000) if started else 0

        if tool_name in SPECIALIST_DISPLAY_LABELS:
            spec_label = SPECIALIST_DISPLAY_LABELS[tool_name]
            await self._emit(
                {
                    "phase": "SPECIALIST_COMPLETED",
                    "actor": spec_label,
                    "toolName": tool_name,
                    "durationMs": duration_ms,
                    "message": f"{spec_label} retornou parecer sintético ({duration_ms} ms).",
                    "timestamp": datetime.now(timezone.utc).isoformat(),
                }
            )
        else:
            actor = self._resolve_actor(run_id)
            await self._emit(
                {
                    "phase": "MCP_TOOL_COMPLETED",
                    "actor": actor,
                    "toolName": tool_name,
                    "durationMs": duration_ms,
                    "message": f"Ferramenta `{tool_name}` concluída ({duration_ms} ms).",
                    "timestamp": datetime.now(timezone.utc).isoformat(),
                }
            )

    async def on_tool_error(
        self,
        error: BaseException,
        *,
        run_id: UUID,
        parent_run_id: Optional[UUID] = None,
        **kwargs: Any,
    ) -> None:
        run_key = str(run_id)
        self._run_starts.pop(run_key, None)
        tool_name = self._run_tool_names.pop(run_key, "mcp_tool")
        await self._emit(
            {
                "phase": "TOOL_ERROR",
                "actor": self._resolve_actor(run_id),
                "toolName": tool_name,
                "message": f"Erro em `{tool_name}`: {str(error)[:120]}",
                "timestamp": datetime.now(timezone.utc).isoformat(),
            }
        )
