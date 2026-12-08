import asyncio
import json
import logging
from typing import Any, AsyncGenerator, Dict, List, Optional
from fastapi import APIRouter, Depends, HTTPException, status
from fastapi.responses import StreamingResponse
from pydantic import BaseModel
from app.core.m2m_auth import verify_m2m_token
from app.agents.aiops.sre_supervisor import run_aiops_autonomous_triage, run_aiops_chat

logger = logging.getLogger(__name__)
router = APIRouter()


class AiopsChatRequest(BaseModel):
    content: str
    history: Optional[List[Dict[str, str]]] = None
    serviceContext: Optional[str] = None
    incidentId: Optional[str] = None
    userId: Optional[str] = None


class AiopsChatResponse(BaseModel):
    message: str
    incidentId: Optional[str] = None
    serviceContext: Optional[str] = None
    specialistsConsulted: Optional[List[str]] = None
    suggestedActions: Optional[List[Dict[str, Any]]] = None
    opikTraceId: Optional[str] = None
    opikTraceUrl: Optional[str] = None


class AiopsAutonomousTriageRequest(BaseModel):
    serviceName: str
    namespace: str = "production"
    severity: str = "HIGH"
    triggerSource: str
    triggerMessage: str
    traceId: Optional[str] = None
    incidentId: Optional[str] = None


class AiopsAutonomousTriageResponse(BaseModel):
    classification: str
    markdownReport: str
    specialistsConsulted: List[str]
    opikTraceId: Optional[str] = None
    opikTraceUrl: Optional[str] = None


@router.post("/aiops/chat", response_model=AiopsChatResponse)
async def aiops_chat_endpoint(
    request: AiopsChatRequest,
    principal: Dict[str, Any] = Depends(verify_m2m_token),
):
    """
    Endpoint interno M2M para o Comandante do Time SRE (AIOps).
    Autenticado via JWT M2M criptográfico (ADR-012) com tracing completo no Opik.
    """
    try:
        effective_user_id = (
            request.userId or principal.get("actor", {}).get("userId") or principal.get("sub")
        )
        logger.info(
            f"[AIOps API] Chat M2M sub={principal.get('sub')} actor={effective_user_id}"
        )
        result = await run_aiops_chat(
            user_prompt=request.content,
            history=request.history,
            service_context=request.serviceContext,
            incident_id=request.incidentId,
            user_id=effective_user_id,
        )

        return AiopsChatResponse(
            message=result["message"],
            incidentId=result.get("incidentId"),
            serviceContext=result.get("serviceContext"),
            specialistsConsulted=result.get("specialistsConsulted"),
            suggestedActions=result.get("suggestedActions"),
            opikTraceId=result.get("opikTraceId"),
            opikTraceUrl=result.get("opikTraceUrl"),
        )
    except Exception as exc:
        logger.exception(f"[AIOps API] Erro ao processar chat de SRE: {exc}", exc_info=True)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Falha interna no SRE Supervisor: {str(exc)}",
        )


@router.post("/aiops/triage", response_model=AiopsAutonomousTriageResponse)
async def aiops_autonomous_triage_endpoint(
    request: AiopsAutonomousTriageRequest,
    principal: Dict[str, Any] = Depends(verify_m2m_token),
):
    """
    Endpoint interno M2M acionado proativamente pelo Sentinela Always-On (ADR-020)
    para executar diagnóstico RCA seletivo com o Time de Especialistas e registrar no Opik.
    """
    try:
        logger.info(
            f"[AIOps Triage] Triagem autônoma M2M sub={principal.get('sub')} service={request.serviceName}"
        )
        result = await run_aiops_autonomous_triage(
            service_name=request.serviceName,
            namespace=request.namespace,
            severity=request.severity,
            trigger_source=request.triggerSource,
            trigger_message=request.triggerMessage,
            trace_id=request.traceId,
            incident_id=request.incidentId,
        )
        return AiopsAutonomousTriageResponse(**result)
    except Exception as exc:
        logger.exception(f"[AIOps Triage] Erro na triagem autônoma: {exc}", exc_info=True)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Falha na triagem autônoma do SRE Supervisor: {str(exc)}",
        )


@router.post("/aiops/triage/stream")
async def aiops_autonomous_triage_stream_endpoint(
    request: AiopsAutonomousTriageRequest,
    principal: Dict[str, Any] = Depends(verify_m2m_token),
):
    """
    Versão Server-Sent Events (SSE) da triagem autônoma M2M:
    Transmite em tempo real cada especialista convocado e ferramenta MCP executada,
    finalizando com o evento `RESULT` contendo o laudo RCA e o link do trace no Opik.
    """
    logger.info(
        f"[AIOps Triage Stream] Streaming M2M sub={principal.get('sub')} service={request.serviceName}"
    )

    async def event_generator() -> AsyncGenerator[str, None]:
        queue: asyncio.Queue[Optional[Dict[str, Any]]] = asyncio.Queue()

        async def emit_step(step: Dict[str, Any]) -> None:
            await queue.put({"event": "STEP", "data": step})

        async def runner() -> None:
            try:
                res = await run_aiops_autonomous_triage(
                    service_name=request.serviceName,
                    namespace=request.namespace,
                    severity=request.severity,
                    trigger_source=request.triggerSource,
                    trigger_message=request.triggerMessage,
                    trace_id=request.traceId,
                    incident_id=request.incidentId,
                    progress_callback=emit_step,
                )
                await queue.put({"event": "RESULT", "data": res})
            except Exception as exc:
                logger.exception(f"[AIOps Triage Stream] Erro: {exc}")
                await queue.put({"event": "ERROR", "data": {"error": str(exc)}})
            finally:
                await queue.put(None)

        task = asyncio.create_task(runner())
        try:
            while True:
                item = await queue.get()
                if item is None:
                    break
                ev = item["event"]
                payload = json.dumps(item["data"], ensure_ascii=False)
                yield f"event: {ev}\ndata: {payload}\n\n"
        finally:
            if not task.done():
                task.cancel()

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )
