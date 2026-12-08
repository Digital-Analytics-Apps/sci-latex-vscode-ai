"""
Testes unitários do Time Hierárquico de Especialistas SRE e endpoint M2M de triagem (ADR-020).
"""

from unittest.mock import AsyncMock, MagicMock, patch
import jwt
import pytest
from fastapi.testclient import TestClient
from langchain_core.messages import AIMessage, ToolMessage

from app.agents.aiops.sre_supervisor import SUPERVISOR_TEAM_TOOLS, run_aiops_autonomous_triage
from app.agents.aiops.team_tools import SPECIALIST_TEAM_TOOLS, _invoke_isolated_specialist
from app.core.config import settings
from app.main import app


def test_supervisor_registers_six_specialist_team_tools_instead_of_raw_tools():
    """Garante que o Comandante SRE delega para os 6 especialistas em quarentena de contexto."""
    tool_names = [t.name for t in SUPERVISOR_TEAM_TOOLS]
    expected_specialists = [
        "consult_k8s_specialist",
        "consult_postgres_specialist",
        "consult_prometheus_specialist",
        "consult_loki_specialist",
        "consult_glitchtip_specialist",
        "consult_opik_specialist",
    ]
    assert len(SPECIALIST_TEAM_TOOLS) == 6
    for spec_name in expected_specialists:
        assert spec_name in tool_names
    # Ferramentas brutas não devem poluir diretamente o supervisor
    assert "loki_query_logs" not in tool_names
    assert "promql_range_query" not in tool_names


@pytest.mark.asyncio
async def test_specialist_context_quarantine_returns_only_final_summary():
    """Garante que logs intermediários do especialista ficam retidos e só o resumo volta ao supervisor."""
    fake_specialist = MagicMock()
    fake_specialist.ainvoke = AsyncMock(
        return_value={
            "messages": [
                ToolMessage(content="5000 linhas brutas de log que não devem vazar", tool_call_id="tc-1"),
                AIMessage(content="Resumo enxuto: falha de pool na porta 6543 (cl_waiting=8)."),
            ]
        }
    )

    summary = await _invoke_isolated_specialist(
        lambda: fake_specialist,
        "postgres_specialist",
        "Verifique PgBouncer",
    )

    assert "Resumo enxuto: falha de pool na porta 6543" in summary
    assert "5000 linhas brutas" not in summary


@pytest.mark.asyncio
async def test_autonomous_triage_classifies_infrastructure_and_tracks_specialists():
    """Valida que a triagem autônoma extrai a classificação e lista os especialistas consultados."""
    fake_commander = MagicMock()
    fake_commander.ainvoke = AsyncMock(
        return_value={
            "messages": [
                ToolMessage(
                    content="Pod compiler terminado com OOMKilled",
                    name="consult_k8s_specialist",
                    tool_call_id="call-1",
                ),
                AIMessage(
                    content="Classificação: INFRASTRUCTURE. O pod sofreu OOMKilled (ExitCode 137)."
                ),
            ]
        }
    )

    with patch("app.agents.aiops.sre_supervisor.get_sre_supervisor_agent", return_value=fake_commander):
        res = await run_aiops_autonomous_triage(
            service_name="compiler-worker",
            namespace="production",
            severity="CRITICAL",
            trigger_source="PROMETHEUS_ALERT",
            trigger_message="Pod OOMKilled",
        )

    assert res["classification"] == "INFRASTRUCTURE"
    assert res["specialistsConsulted"] == ["consult_k8s_specialist"]


def test_triage_endpoint_enforces_m2m_jwt_and_returns_report():
    """Garante que POST /internal/v1/aiops/triage rejeita sem JWT M2M (401) e aceita com JWT válido."""
    client = TestClient(app)
    payload = {
        "serviceName": "pgbouncer",
        "namespace": "production",
        "severity": "HIGH",
        "triggerSource": "PROMETHEUS_ALERT",
        "triggerMessage": "cl_waiting > 5",
    }

    unauth_resp = client.post("/internal/v1/aiops/triage", json=payload)
    assert unauth_resp.status_code == 401

    token = jwt.encode(
        {
            "type": "SERVICE",
            "sub": "service:aiops",
            "scopes": ["aiops:chat", "observability:read"],
        },
        settings.JWT_SECRET,
        algorithm="HS256",
    )

    with patch(
        "app.api.v1.endpoints.aiops.run_aiops_autonomous_triage",
        new=AsyncMock(
            return_value={
                "classification": "INFRASTRUCTURE",
                "markdownReport": "Pool saturado no PgBouncer.",
                "specialistsConsulted": ["consult_postgres_specialist"],
            }
        ),
    ):
        ok_resp = client.post(
            "/internal/v1/aiops/triage",
            json=payload,
            headers={"Authorization": f"Bearer {token}"},
        )
        assert ok_resp.status_code == 200
        body = ok_resp.json()
        assert body["classification"] == "INFRASTRUCTURE"
        assert body["specialistsConsulted"] == ["consult_postgres_specialist"]
