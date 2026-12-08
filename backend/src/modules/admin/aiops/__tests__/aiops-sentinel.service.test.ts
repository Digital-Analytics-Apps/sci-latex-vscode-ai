import { beforeEach, describe, expect, it, vi } from 'vitest';
import { McpGatewayService } from '../../../../infra/mcp/mcp-gateway.service';
import {
  AiopsConcurrencyConflictError,
  IAiopsAlwaysOnRepository,
} from '../../../../repositories/aiops-always-on.repository';
import { ActionAuditService } from '../action-audit.service';
import { AiopsSentinelService } from '../aiops-sentinel.service';

describe('AIOps Always-On Sentinel Service & 4 Shields (ADR-020)', () => {
  let mockRepo: {
    [K in keyof IAiopsAlwaysOnRepository]: ReturnType<typeof vi.fn>;
  };
  let mockMcp: {
    queryK8sPods: ReturnType<typeof vi.fn>;
    queryLokiLogs: ReturnType<typeof vi.fn>;
    queryGlitchTipIssues: ReturnType<typeof vi.fn>;
    restartK8sDeployment: ReturnType<typeof vi.fn>;
  };
  let sentinel: AiopsSentinelService;

  beforeEach(() => {
    vi.clearAllMocks();

    mockRepo = {
      hasRecentActiveIncidentWithinCooldown: vi.fn().mockResolvedValue(false),
      enqueueInboxEvent: vi.fn().mockResolvedValue({
        accepted: true,
        duplicate: false,
        eventId: 'aaaa1111-1111-4111-8111-111111111111',
      }),
      claimNextPendingEvent: vi.fn().mockResolvedValue(null),
      markEventSkippedStale: vi.fn().mockResolvedValue(undefined),
      findOrCreateOpenIncident: vi.fn(),
      getIncidentById: vi.fn(),
      commitIncidentTurnAtomically: vi.fn().mockResolvedValue({ newVersion: 2, newGeneration: 1 }),
      schedulePostMitigationCheck: vi
        .fn()
        .mockResolvedValue({ scheduled: true, expectedGeneration: 2 }),
      promoteDueTimersToInbox: vi.fn().mockResolvedValue(0),
      flushPendingOutbox: vi.fn().mockResolvedValue([]),
      getQueueMetrics: vi.fn().mockResolvedValue({
        pendingInbox: 0,
        processingInbox: 0,
        scheduledTimers: 0,
        pendingOutbox: 0,
      }),
      getLedgerHistory: vi.fn().mockResolvedValue({
        inboxEvents: [],
        timers: [],
        outboxMessages: [],
      }),
    };

    mockMcp = {
      queryK8sPods: vi.fn().mockResolvedValue([]),
      queryLokiLogs: vi.fn().mockResolvedValue([]),
      queryGlitchTipIssues: vi.fn().mockResolvedValue([]),
      restartK8sDeployment: vi.fn().mockResolvedValue(true),
    };

    sentinel = new AiopsSentinelService(
      mockRepo as unknown as IAiopsAlwaysOnRepository,
      mockMcp as unknown as McpGatewayService,
      'worker-test-1'
    );
  });

  it('Escudo 1 & Cooldown: deve bloquear alertas em tempestade (cooldown 15m) e duplicatas idempotentes', async () => {
    const payload = {
      idempotencyKey: 'prom-alert-001',
      serviceName: 'pgbouncer',
      namespace: 'production',
      severity: 'HIGH' as const,
      triggerSource: 'PROMETHEUS_ALERT' as const,
      triggerMessage: 'cl_waiting > 5',
    };

    // 1. Aceita o primeiro alerta normalmente
    const first = await sentinel.ingestAlertWebhook(payload);
    expect(first.accepted).toBe(true);
    expect(first.outcome).toBe('ENQUEUED');

    // 2. Se for reenvio repetido da rede, retorna DUPLICATE_IGNORED
    mockRepo.enqueueInboxEvent.mockResolvedValueOnce({ accepted: false, duplicate: true });
    const dup = await sentinel.ingestAlertWebhook(payload);
    expect(dup.accepted).toBe(false);
    expect(dup.outcome).toBe('DUPLICATE_IGNORED');

    // 3. Se já existe incidente aberto nos últimos 15 minutos, ignora tempestade (COOLDOWN_SKIPPED)
    mockRepo.hasRecentActiveIncidentWithinCooldown.mockResolvedValueOnce(true);
    const storm = await sentinel.ingestAlertWebhook({
      ...payload,
      idempotencyKey: 'prom-alert-002',
    });
    expect(storm.accepted).toBe(false);
    expect(storm.outcome).toBe('COOLDOWN_SKIPPED');
  });

  it('Porteiro Passivo (Zero LLM): deve detectar pod OOMKilled autonomamente e ficar quieto quando saudável', async () => {
    const now = new Date('2026-12-06T12:00:00Z');

    // Cluster saudável -> 0 eventos enfileirados
    const healthyCount = await sentinel.pollPassiveTelemetryAnomalies(now);
    expect(healthyCount).toBe(0);

    // Surge pod terminado por OOMKilled (ExitCode 137) -> enfileira alerta proativo
    mockMcp.queryK8sPods.mockResolvedValueOnce([
      {
        podName: 'compiler-worker-7f9b8',
        namespace: 'production',
        status: 'CrashLoopBackOff',
        restartCount: 4,
        lastTerminationReason: 'OOMKilled',
        lastTerminationExitCode: 137,
        isReady: false,
        events: [],
      },
    ]);

    const detectedCount = await sentinel.pollPassiveTelemetryAnomalies(now);
    expect(detectedCount).toBe(1);
    expect(mockRepo.enqueueInboxEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'ALERT_TRIGGERED',
        entityKey: 'service:compiler-worker',
      })
    );
  });

  it('Claim-Think-Commit: deve investigar alerta proativamente fora do DB e gravar RCA + Outbox com OCC', async () => {
    const incidentId = 'bbbb2222-2222-4222-8222-222222222222';
    mockRepo.claimNextPendingEvent.mockResolvedValueOnce({
      id: 'evt-1',
      idempotencyKey: 'prom-1',
      entityKey: 'service:compiler-worker',
      incidentId: null,
      eventType: 'ALERT_TRIGGERED',
      payload: {
        serviceName: 'compiler-worker',
        namespace: 'production',
        severity: 'CRITICAL',
        triggerSource: 'PROMETHEUS_ALERT',
        triggerMessage: 'Container killed',
      },
      expectedGeneration: null,
      attempts: 1,
    });

    mockRepo.findOrCreateOpenIncident.mockResolvedValueOnce({
      id: incidentId,
      serviceName: 'compiler-worker',
      namespace: 'production',
      severity: 'CRITICAL',
      status: 'OPEN',
      triggerSource: 'PROMETHEUS_ALERT',
      triggerMessage: 'Container killed',
      traceId: null,
      version: 1,
      stageGeneration: 1,
      followupsInStage: 0,
      detectedAt: new Date(),
      resolvedAt: null,
    });

    mockMcp.queryK8sPods.mockResolvedValueOnce([
      {
        podName: 'compiler-worker-xyz',
        namespace: 'production',
        status: 'CrashLoopBackOff',
        restartCount: 2,
        lastTerminationReason: 'OOMKilled',
        lastTerminationExitCode: 137,
        isReady: false,
        events: [],
      },
    ]);

    const outcome = await sentinel.processNextInboxTurn();
    expect(outcome).toBe('INVESTIGATED');
    expect(mockRepo.commitIncidentTurnAtomically).toHaveBeenCalledWith(
      expect.objectContaining({
        incidentId,
        expectedVersion: 1,
        nextStatus: 'INVESTIGATING',
        rcaReport: expect.objectContaining({
          classification: 'INFRASTRUCTURE',
        }),
      })
    );
  });

  it('Escudo 4 (Timer Zumbi): deve descartar POST_MITIGATION_CHECK de geração antiga sem consultar MCP/LLM', async () => {
    const incidentId = 'cccc3333-3333-4333-8333-333333333333';
    mockRepo.claimNextPendingEvent.mockResolvedValueOnce({
      id: 'evt-stale-timer',
      idempotencyKey: 'timer:fire:99',
      entityKey: `incident:${incidentId}`,
      incidentId,
      eventType: 'POST_MITIGATION_CHECK',
      payload: { reason: 'Timer velho da geração 2' },
      expectedGeneration: 2, // Timer nasceu na geração 2
      attempts: 1,
    });

    mockRepo.getIncidentById.mockResolvedValueOnce({
      id: incidentId,
      serviceName: 'compiler-worker',
      namespace: 'production',
      severity: 'HIGH',
      status: 'RESOLVED',
      triggerSource: 'PROMETHEUS_ALERT',
      triggerMessage: 'OOM',
      traceId: null,
      version: 5,
      stageGeneration: 3, // Incidente já avançou para geração 3!
      followupsInStage: 0,
      detectedAt: new Date(),
      resolvedAt: new Date(),
    });

    const outcome = await sentinel.processNextInboxTurn();
    expect(outcome).toBe('SKIPPED_STALE');
    expect(mockRepo.markEventSkippedStale).toHaveBeenCalledWith(
      'evt-stale-timer',
      expect.any(Date)
    );
    expect(mockMcp.queryK8sPods).not.toHaveBeenCalled();
  });

  it('Validação Pós-Mitigação & Escudo 2 (Guardrail): deve auto-resolver quando saudável e cortar loop após 2 tentativas', async () => {
    const incidentId = 'dddd4444-4444-4444-8444-444444444444';

    // Caso A: Serviço voltou a ficar saudável -> AUTO_RESOLVED!
    mockRepo.claimNextPendingEvent.mockResolvedValueOnce({
      id: 'evt-heal-ok',
      idempotencyKey: 'timer:fire:10',
      entityKey: `incident:${incidentId}`,
      incidentId,
      eventType: 'POST_MITIGATION_CHECK',
      payload: {},
      expectedGeneration: 2,
      attempts: 1,
    });
    mockRepo.getIncidentById.mockResolvedValueOnce({
      id: incidentId,
      serviceName: 'compiler-worker',
      namespace: 'production',
      severity: 'HIGH',
      status: 'MITIGATED',
      triggerSource: 'PROMETHEUS_ALERT',
      triggerMessage: 'OOM',
      traceId: null,
      version: 3,
      stageGeneration: 2,
      followupsInStage: 0,
      detectedAt: new Date(),
      resolvedAt: null,
    });
    mockMcp.queryK8sPods.mockResolvedValueOnce([
      {
        podName: 'compiler-worker-healthy',
        namespace: 'production',
        status: 'Running',
        restartCount: 0,
        isReady: true,
        events: [],
      },
    ]);

    const resolvedOutcome = await sentinel.processNextInboxTurn();
    expect(resolvedOutcome).toBe('AUTO_RESOLVED');
    expect(mockRepo.commitIncidentTurnAtomically).toHaveBeenCalledWith(
      expect.objectContaining({
        nextStatus: 'RESOLVED',
        incrementStageGeneration: true,
      })
    );

    // Caso B: Continua falhando na 2ª tentativa -> GUARDRAIL_STOPPED (sem nextTimer!)
    mockRepo.claimNextPendingEvent.mockResolvedValueOnce({
      id: 'evt-heal-fail-2',
      idempotencyKey: 'timer:fire:11',
      entityKey: `incident:${incidentId}`,
      incidentId,
      eventType: 'POST_MITIGATION_CHECK',
      payload: {},
      expectedGeneration: 2,
      attempts: 1,
    });
    mockRepo.getIncidentById.mockResolvedValueOnce({
      id: incidentId,
      serviceName: 'compiler-worker',
      namespace: 'production',
      severity: 'HIGH',
      status: 'MITIGATED',
      triggerSource: 'PROMETHEUS_ALERT',
      triggerMessage: 'OOM',
      traceId: null,
      version: 4,
      stageGeneration: 2,
      followupsInStage: 1, // Já havia feito 1 tentativa antes -> esta é a 2ª (atinge MAX=2)
      detectedAt: new Date(),
      resolvedAt: null,
    });
    mockMcp.queryK8sPods.mockResolvedValueOnce([
      {
        podName: 'compiler-worker-crash',
        namespace: 'production',
        status: 'CrashLoopBackOff',
        restartCount: 6,
        lastTerminationExitCode: 137,
        isReady: false,
        events: [],
      },
    ]);

    const guardrailOutcome = await sentinel.processNextInboxTurn();
    expect(guardrailOutcome).toBe('GUARDRAIL_STOPPED');
  });

  it('ActionAuditService + Escudo 3 (OCC): deve agendar timer de 10 min após aprovação humana e propagar erro OCC', async () => {
    const incidentId = 'eeee5555-5555-4555-8555-555555555555';
    const mockPrisma = {
      aiopsActionAuditLedger: {
        create: vi.fn().mockResolvedValue({
          id: 'ffff6666-6666-4666-8666-666666666666',
          actionType: 'K8S_DEPLOYMENT_RESTART',
          targetResource: 'production/compiler-worker',
          executionStatus: 'SUCCESS',
          executedAt: new Date('2026-12-06T12:00:00Z'),
        }),
      },
    };

    const auditSvc = new ActionAuditService(
      mockMcp as unknown as McpGatewayService,
      mockPrisma as never,
      mockRepo as unknown as IAiopsAlwaysOnRepository
    );

    const execRes = await auditSvc.executeRemediationAction(
      'admin-1',
      'admin@scia.io',
      '127.0.0.1',
      {
        incidentId,
        actionType: 'K8S_DEPLOYMENT_RESTART',
        targetResource: 'production/compiler-worker',
        parameters: {},
        userConfirmation: true,
      }
    );

    expect(execRes.postMitigationTimerScheduled).toBe(true);
    expect(mockRepo.schedulePostMitigationCheck).toHaveBeenCalledWith(
      incidentId,
      10,
      expect.any(Date)
    );

    // Simula conflito OCC durante o commit
    mockRepo.claimNextPendingEvent.mockResolvedValueOnce({
      id: 'evt-occ',
      idempotencyKey: 'prom-occ',
      entityKey: 'service:api',
      incidentId: null,
      eventType: 'ALERT_TRIGGERED',
      payload: { serviceName: 'api', triggerMessage: '500' },
      expectedGeneration: null,
      attempts: 1,
    });
    mockRepo.findOrCreateOpenIncident.mockResolvedValueOnce({
      id: incidentId,
      serviceName: 'api',
      namespace: 'production',
      severity: 'HIGH',
      status: 'OPEN',
      triggerSource: 'PROMETHEUS_ALERT',
      triggerMessage: '500',
      traceId: null,
      version: 2,
      stageGeneration: 1,
      followupsInStage: 0,
      detectedAt: new Date(),
      resolvedAt: null,
    });
    mockRepo.commitIncidentTurnAtomically.mockRejectedValueOnce(
      new AiopsConcurrencyConflictError(incidentId, 2)
    );

    await expect(sentinel.processNextInboxTurn()).rejects.toThrow(AiopsConcurrencyConflictError);
  });
});
