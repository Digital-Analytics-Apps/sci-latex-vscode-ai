import crypto from 'node:crypto';
import axios from 'axios';
import { env } from '../../../config/env';
import { McpGatewayService } from '../../../infra/mcp/mcp-gateway.service';
import { telemetryBus } from '../../../infra/telemetry-bus';
import {
  IAiopsAlwaysOnRepository,
  PrismaAiopsAlwaysOnRepository,
} from '../../../repositories/aiops-always-on.repository';
import {
  AiopsAlertWebhookRequest,
  AiopsAlertWebhookResponse,
  AiopsLiveStepEvent,
  AiopsSentinelLedgerResponse,
  AiopsSentinelStatusResponse,
  AiopsSentinelTickResponse,
  AiopsShieldInterceptionItem,
  AiopsSimulateAlertRequest,
  IncidentSeverity,
  RcaClassification,
} from './aiops.schemas';

interface AutonomousTriageApiResponse {
  classification: RcaClassification;
  markdownReport: string;
  specialistsConsulted: string[];
  opikTraceId?: string | null;
  opikTraceUrl?: string | null;
}

export interface InboxTurnExecutionDetails {
  outcome: AiopsSentinelTickResponse['inboxOutcome'];
  incidentId?: string | null;
  serviceName?: string | null;
  specialistsConsulted?: string[];
  opikTraceId?: string | null;
  opikTraceUrl?: string | null;
}

export type LiveStepCallback = (step: AiopsLiveStepEvent) => void;

export class AiopsSentinelService {
  static readonly COOLDOWN_MINUTES = 15;
  static readonly POST_MITIGATION_DELAY_MINUTES = 10;
  static readonly MAX_FOLLOWUPS_PER_STAGE = 2;
  static readonly CLAIM_LEASE_MS = 360_000;
  private static readonly MAX_SHIELD_RING_SIZE = 80;
  private static readonly shieldInterceptionsRing: AiopsShieldInterceptionItem[] = [];

  private loopTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly repository: IAiopsAlwaysOnRepository = new PrismaAiopsAlwaysOnRepository(),
    private readonly mcpGateway: McpGatewayService = new McpGatewayService(),
    private readonly workerId: string = `aiops-sentinel-${process.pid}`
  ) {}

  private static recordShieldInterception(entry: Omit<AiopsShieldInterceptionItem, 'id'>): void {
    AiopsSentinelService.shieldInterceptionsRing.unshift({
      id: crypto.randomUUID(),
      ...entry,
    });
    if (
      AiopsSentinelService.shieldInterceptionsRing.length >
      AiopsSentinelService.MAX_SHIELD_RING_SIZE
    ) {
      AiopsSentinelService.shieldInterceptionsRing.length =
        AiopsSentinelService.MAX_SHIELD_RING_SIZE;
    }
  }

  /**
   * Porta de entrada ativa (Webhook M2M do Prometheus Alertmanager / GlitchTip):
   * Aplica Wakeup Gate de Cooldown (15 min) + Escudo 1 de Idempotência na Inbox.
   */
  async ingestAlertWebhook(
    request: AiopsAlertWebhookRequest,
    now: Date = new Date()
  ): Promise<AiopsAlertWebhookResponse> {
    const cooldownSince = new Date(now.getTime() - AiopsSentinelService.COOLDOWN_MINUTES * 60_000);

    const inCooldown = await this.repository.hasRecentActiveIncidentWithinCooldown(
      request.serviceName,
      cooldownSince
    );
    if (inCooldown) {
      AiopsSentinelService.recordShieldInterception({
        shieldType: 'ALERT_STORM_COOLDOWN',
        idempotencyKey: request.idempotencyKey,
        serviceName: request.serviceName,
        reason: `Alerta suprimido pela janela anti-tempestade de ${AiopsSentinelService.COOLDOWN_MINUTES} min (incidente já ativo).`,
        interceptedAt: now.toISOString(),
      });
      return {
        accepted: false,
        outcome: 'COOLDOWN_SKIPPED',
      };
    }

    const res = await this.repository.enqueueInboxEvent({
      idempotencyKey: request.idempotencyKey,
      entityKey: `service:${request.serviceName}`,
      eventType: 'ALERT_TRIGGERED',
      payload: {
        serviceName: request.serviceName,
        namespace: request.namespace,
        severity: request.severity,
        triggerSource: request.triggerSource,
        triggerMessage: request.triggerMessage,
        traceId: request.traceId ?? null,
      },
      availableAt: now,
    });

    if (res.duplicate) {
      AiopsSentinelService.recordShieldInterception({
        shieldType: 'IDEMPOTENCY_DUPLICATE',
        idempotencyKey: request.idempotencyKey,
        serviceName: request.serviceName,
        reason: `Chave de idempotência "${request.idempotencyKey}" já registrada na Event Inbox ACID.`,
        interceptedAt: now.toISOString(),
      });
      return {
        accepted: false,
        outcome: 'DUPLICATE_IGNORED',
      };
    }

    return {
      accepted: true,
      outcome: 'ENQUEUED',
      eventId: res.eventId,
    };
  }

  /**
   * Simulador de alertas integrado ao painel Admin para testar os escudos e o Time SRE com 1 clique.
   */
  async simulateAlert(
    preset: AiopsSimulateAlertRequest['preset'],
    now: Date = new Date()
  ): Promise<AiopsAlertWebhookResponse> {
    const suffix = `${now.getTime()}-${Math.random().toString(36).slice(2, 6)}`;
    if (preset === 'DUPLICATE_SHIELD_TEST') {
      return this.ingestAlertWebhook(
        {
          idempotencyKey: 'sim-fixed-duplicate-key-001',
          serviceName: 'sci-latex-pgbouncer',
          namespace: 'production',
          severity: 'MEDIUM',
          triggerSource: 'PROMETHEUS_ALERT',
          triggerMessage:
            'Simulação de reentrega duplicada de webhook para validar o Escudo de Idempotência ACID.',
        },
        now
      );
    }

    if (preset === 'COMPILER_OOM') {
      return this.ingestAlertWebhook(
        {
          idempotencyKey: `sim-compiler-oom-${suffix}`,
          serviceName: `sci-latex-compiler-${suffix.slice(-4)}`,
          namespace: 'production',
          severity: 'CRITICAL',
          triggerSource: 'PROMETHEUS_ALERT',
          triggerMessage:
            'Pod sci-latex-compiler encerrado com OOMKilled (ExitCode 137) durante compilação TeX Live pesada.',
        },
        now
      );
    }

    if (preset === 'BACKEND_LATENCY') {
      return this.ingestAlertWebhook(
        {
          idempotencyKey: `sim-backend-lat-${suffix}`,
          serviceName: `sci-latex-gateway-${suffix.slice(-4)}`,
          namespace: 'production',
          severity: 'HIGH',
          triggerSource: 'GLITCHTIP_ISSUE',
          triggerMessage:
            'Latência P99 acima de 1.8s e pico de timeouts HTTP 504 nas rotas colaborativas.',
        },
        now
      );
    }

    return this.ingestAlertWebhook(
      {
        idempotencyKey: `sim-pg-pool-${suffix}`,
        serviceName: `sci-latex-db-${suffix.slice(-4)}`,
        namespace: 'production',
        severity: 'HIGH',
        triggerSource: 'PROMETHEUS_ALERT',
        triggerMessage:
          'Auditoria preventiva solicitada: verificar Cache Hit Ratio, conexões ativas e locks no PostgreSQL 16.',
      },
      now
    );
  }

  /**
   * Porteiro Passivo Leve (Zero LLM!):
   * Inspeciona em código determinístico se surgiram pods OOMKilled ou exceções críticas novas.
   */
  async pollPassiveTelemetryAnomalies(now: Date = new Date()): Promise<number> {
    const [podsRes, issuesRes] = await Promise.allSettled([
      this.mcpGateway.queryK8sPods('production'),
      this.mcpGateway.queryGlitchTipIssues(),
    ]);

    let enqueued = 0;
    const hourBucket = now.toISOString().slice(0, 13);

    if (podsRes.status === 'fulfilled') {
      for (const pod of podsRes.value) {
        if (pod.lastTerminationExitCode === 137 || pod.lastTerminationReason === 'OOMKilled') {
          const serviceName = pod.podName.split('-').slice(0, 2).join('-') || pod.podName;
          const webhookRes = await this.ingestAlertWebhook(
            {
              idempotencyKey: `passive:oom:${pod.podName}:${pod.restartCount}:${hourBucket}`,
              serviceName,
              namespace: pod.namespace,
              severity: 'CRITICAL',
              triggerSource: 'PASSIVE_SENTINEL',
              triggerMessage: `Pod ${pod.podName} detectado com OOMKilled (ExitCode 137, restarts=${pod.restartCount}).`,
            },
            now
          );
          if (webhookRes.accepted) {
            enqueued += 1;
          }
        }
      }
    }

    if (issuesRes.status === 'fulfilled') {
      for (const issue of issuesRes.value.slice(0, 3)) {
        if (issue.count >= 5) {
          const webhookRes = await this.ingestAlertWebhook(
            {
              idempotencyKey: `passive:glitchtip:${issue.issueId}:${hourBucket}`,
              serviceName: issue.culprit || 'scia-backend',
              namespace: 'production',
              severity: 'HIGH',
              triggerSource: 'GLITCHTIP_ISSUE',
              triggerMessage: `Exceção recorrente (${issue.count}x): ${issue.title}`,
            },
            now
          );
          if (webhookRes.accepted) {
            enqueued += 1;
          }
        }
      }
    }

    return enqueued;
  }

  /**
   * Processa 1 turno da Event Inbox seguindo estritamente o padrão Claim (1ms) -> Think (fora do DB) -> Commit (1ms):
   * Protegido pelos 4 Escudos (Idempotência, Guardrails, OCC `version` e Epoch `stageGeneration`).
   */
  async processNextInboxTurn(
    m2mToken?: string,
    now: Date = new Date(),
    onStep?: LiveStepCallback
  ): Promise<AiopsSentinelTickResponse['inboxOutcome']> {
    const details = await this.processNextInboxTurnDetailed(m2mToken, now, onStep);
    return details.outcome;
  }

  async processNextInboxTurnDetailed(
    m2mToken?: string,
    now: Date = new Date(),
    onStep?: LiveStepCallback
  ): Promise<InboxTurnExecutionDetails> {
    const emit = (phase: string, actor: string, message: string, toolName?: string) => {
      onStep?.({
        phase,
        actor,
        toolName: toolName ?? null,
        message,
        timestamp: new Date().toISOString(),
      });
    };

    const claimed = await this.repository.claimNextPendingEvent(
      this.workerId,
      AiopsSentinelService.CLAIM_LEASE_MS,
      now
    );

    if (!claimed) {
      emit(
        'INBOX_EMPTY',
        'Event Inbox ACID',
        'Nenhum evento pendente na Inbox — 0 tokens de LLM consumidos neste ciclo.'
      );
      return { outcome: 'EMPTY' };
    }

    emit(
      'INBOX_CLAIMED',
      'Event Inbox ACID',
      `Evento "${claimed.idempotencyKey}" reivindicado via lease por coluna (${this.workerId}).`
    );

    if (claimed.eventType === 'ALERT_TRIGGERED') {
      const serviceName = String(claimed.payload.serviceName ?? 'unknown-service');
      const namespace = String(claimed.payload.namespace ?? 'production');
      const severity = (claimed.payload.severity as IncidentSeverity | undefined) ?? 'HIGH';
      const triggerSource = String(claimed.payload.triggerSource ?? 'PROMETHEUS_ALERT');
      const triggerMessage = String(claimed.payload.triggerMessage ?? 'Anomalia detectada');
      const traceId = claimed.payload.traceId ? String(claimed.payload.traceId) : null;

      const incident = await this.repository.findOrCreateOpenIncident({
        serviceName,
        namespace,
        severity,
        triggerSource,
        triggerMessage,
        traceId,
      });

      emit(
        'INCIDENT_LINKED',
        'Orquestrador Always-On',
        `Incidente #${incident.id.slice(0, 8)} (${serviceName}) aberto/vinculado (versão OCC v${incident.version}).`
      );

      const synthesis = await this.buildAutonomousRcaOutsideTransaction(
        {
          incidentId: incident.id,
          serviceName,
          namespace,
          severity,
          triggerSource,
          triggerMessage,
          traceId,
        },
        m2mToken,
        onStep
      );

      await this.repository.commitIncidentTurnAtomically({
        inboxEventId: claimed.id,
        incidentId: incident.id,
        expectedVersion: incident.version,
        nextStatus: 'INVESTIGATING',
        incrementStageGeneration: false,
        nextFollowupsInStage: incident.followupsInStage,
        rcaReport: synthesis,
        outboxMessage: {
          idempotencyKey: `outbox:rca:${claimed.id}`,
          channel: 'admin_sse',
          payload: {
            type: 'AIOPS_PROACTIVE_RCA_READY',
            incidentId: incident.id,
            serviceName,
            classification: synthesis.classification,
            summary: synthesis.rootCauseSummary,
            opikTraceUrl: synthesis.opikTraceUrl ?? null,
          },
        },
      });

      emit(
        'ACID_COMMIT',
        'PostgreSQL OCC + Outbox',
        `Commit atômico concluído (v${incident.version} -> v${incident.version + 1})! Laudo RCA salvo.`
      );

      return {
        outcome: 'INVESTIGATED',
        incidentId: incident.id,
        serviceName,
        specialistsConsulted: synthesis.specialistsConsulted,
        opikTraceId: synthesis.opikTraceId ?? null,
        opikTraceUrl: synthesis.opikTraceUrl ?? null,
      };
    }

    if (claimed.eventType === 'POST_MITIGATION_CHECK' && claimed.incidentId) {
      const incident = await this.repository.getIncidentById(claimed.incidentId);
      if (!incident) {
        await this.repository.markEventSkippedStale(claimed.id, now);
        return { outcome: 'SKIPPED_STALE' };
      }

      if (
        claimed.expectedGeneration !== null &&
        claimed.expectedGeneration !== incident.stageGeneration
      ) {
        AiopsSentinelService.recordShieldInterception({
          shieldType: 'STALE_GENERATION_GATE',
          idempotencyKey: claimed.idempotencyKey,
          serviceName: incident.serviceName,
          reason: `Timer descartado: geração esperada (${claimed.expectedGeneration}) != geração atual (${incident.stageGeneration}).`,
          interceptedAt: now.toISOString(),
        });
        await this.repository.markEventSkippedStale(claimed.id, now);
        emit(
          'STALE_SKIPPED',
          'Escudo Epoch (stageGeneration)',
          `Timer obsoleto descartado com 0 tokens (geração ${claimed.expectedGeneration} != ${incident.stageGeneration}).`
        );
        return {
          outcome: 'SKIPPED_STALE',
          incidentId: incident.id,
          serviceName: incident.serviceName,
        };
      }

      emit(
        'POST_MITIGATION_VERIFY',
        'Validador Pós-Mitigação',
        `Verificando saúde real de ${incident.serviceName} após janela de estabilização...`
      );

      const isHealthy = await this.verifyServiceRecoveredOutsideTransaction(
        incident.serviceName,
        incident.namespace
      );

      if (isHealthy) {
        await this.repository.commitIncidentTurnAtomically({
          inboxEventId: claimed.id,
          incidentId: incident.id,
          expectedVersion: incident.version,
          nextStatus: 'RESOLVED',
          incrementStageGeneration: true,
          nextFollowupsInStage: 0,
          resolvedAt: now,
          outboxMessage: {
            idempotencyKey: `outbox:resolved:${claimed.id}`,
            channel: 'admin_sse',
            payload: {
              type: 'AIOPS_INCIDENT_AUTO_RESOLVED',
              incidentId: incident.id,
              serviceName: incident.serviceName,
              message: `Serviço ${incident.serviceName} estabilizado com sucesso após validação pós-mitigação.`,
            },
          },
        });
        emit(
          'AUTO_RESOLVED',
          'PostgreSQL OCC + Outbox',
          `Serviço ${incident.serviceName} recuperado! Incidente fechado autonomamente (RESOLVED).`
        );
        return {
          outcome: 'AUTO_RESOLVED',
          incidentId: incident.id,
          serviceName: incident.serviceName,
        };
      }

      const nextFollowups = incident.followupsInStage + 1;
      if (nextFollowups >= AiopsSentinelService.MAX_FOLLOWUPS_PER_STAGE) {
        await this.repository.commitIncidentTurnAtomically({
          inboxEventId: claimed.id,
          incidentId: incident.id,
          expectedVersion: incident.version,
          nextStatus: 'INVESTIGATING',
          incrementStageGeneration: false,
          nextFollowupsInStage: nextFollowups,
          outboxMessage: {
            idempotencyKey: `outbox:guardrail:${claimed.id}`,
            channel: 'admin_sse',
            payload: {
              type: 'AIOPS_GUARDRAIL_ESCALATION',
              incidentId: incident.id,
              serviceName: incident.serviceName,
              message: `Atenção: ${incident.serviceName} permanece instável após ${nextFollowups} verificações pós-mitigação. Auto-agendamento pausado para intervenção humana.`,
            },
          },
        });
        emit(
          'GUARDRAIL_STOPPED',
          'Escudo de Guardrail',
          `Limite máximo de ${AiopsSentinelService.MAX_FOLLOWUPS_PER_STAGE} follow-ups atingido. Escalado ao operador humano.`
        );
        return {
          outcome: 'GUARDRAIL_STOPPED',
          incidentId: incident.id,
          serviceName: incident.serviceName,
        };
      }

      const nextFireAt = new Date(
        now.getTime() + AiopsSentinelService.POST_MITIGATION_DELAY_MINUTES * 60_000
      );
      await this.repository.commitIncidentTurnAtomically({
        inboxEventId: claimed.id,
        incidentId: incident.id,
        expectedVersion: incident.version,
        nextStatus: 'MITIGATED',
        incrementStageGeneration: false,
        nextFollowupsInStage: nextFollowups,
        nextTimer: {
          expectedGeneration: incident.stageGeneration,
          reason: `Reverificação pós-mitigação #${nextFollowups + 1}`,
          fireAt: nextFireAt,
        },
      });
      emit(
        'RECHECK_SCHEDULED',
        'Relógio Durável (AiopsTimer)',
        `Serviço ainda em estabilização — novo timer agendado (+${AiopsSentinelService.POST_MITIGATION_DELAY_MINUTES} min).`
      );
      return {
        outcome: 'RECHECK_SCHEDULED',
        incidentId: incident.id,
        serviceName: incident.serviceName,
      };
    }

    await this.repository.markEventSkippedStale(claimed.id, now);
    return { outcome: 'SKIPPED_STALE' };
  }

  /**
   * Executa um ciclo completo do "Porteiro Noturno" (Passivo -> Timers -> Inbox -> Outbox SSE).
   */
  async runSentinelTick(
    m2mToken?: string,
    now: Date = new Date(),
    onStep?: LiveStepCallback
  ): Promise<AiopsSentinelTickResponse> {
    const startedMs = Date.now();
    const emit = (phase: string, actor: string, message: string) => {
      onStep?.({
        phase,
        actor,
        toolName: null,
        message,
        timestamp: new Date().toISOString(),
      });
    };

    emit(
      'PASSIVE_SCAN',
      'Porteiro Passivo (Zero-LLM)',
      'Varrendo pods Kubernetes (OOMKilled) e exceções GlitchTip sem acionar LLM...'
    );
    const passiveAnomaliesEnqueued = await this.pollPassiveTelemetryAnomalies(now);

    emit(
      'TIMERS_CHECK',
      'Relógio Durável (AiopsTimer)',
      `Porteiro passivo concluído (${passiveAnomaliesEnqueued} novas anomalias). Verificando timers vencidos...`
    );
    const timersPromoted = await this.repository.promoteDueTimersToInbox(now);

    const turnDetails = await this.processNextInboxTurnDetailed(m2mToken, now, onStep);
    const delivered = await this.repository.flushPendingOutbox(25, now);

    for (const msg of delivered) {
      telemetryBus.publishTrafficEvent({
        flowType: 'AI_CHAT',
        edgeId: 'edge-fastify-sciai',
        sourceNodeId: 'sciai-engine',
        targetNodeId: 'fastify-gateway',
        direction: 'backward',
        description: `[AIOps Always-On] Evento despachado (${String(msg.payload.type ?? msg.channel)})`,
        durationMs: 120,
      });
    }

    const durationMs = Date.now() - startedMs;
    emit(
      'TICK_COMPLETED',
      'Sentinela Always-On',
      `Ciclo finalizado em ${durationMs} ms (desfecho=${turnDetails.outcome}, outbox=${delivered.length}).`
    );

    return {
      passiveAnomaliesEnqueued,
      timersPromoted,
      inboxOutcome: turnDetails.outcome,
      outboxFlushed: delivered.length,
      incidentId: turnDetails.incidentId ?? null,
      serviceName: turnDetails.serviceName ?? null,
      specialistsConsulted: turnDetails.specialistsConsulted ?? [],
      opikTraceId: turnDetails.opikTraceId ?? null,
      opikTraceUrl: turnDetails.opikTraceUrl ?? null,
      durationMs,
    };
  }

  async getSentinelStatus(): Promise<AiopsSentinelStatusResponse> {
    const metrics = await this.repository.getQueueMetrics();
    return {
      ...metrics,
      cooldownWindowMinutes: AiopsSentinelService.COOLDOWN_MINUTES,
      maxFollowupsPerStage: AiopsSentinelService.MAX_FOLLOWUPS_PER_STAGE,
    };
  }

  async getSentinelLedger(limit: number = 40): Promise<AiopsSentinelLedgerResponse> {
    const dbHistory = await this.repository.getLedgerHistory(limit);
    return {
      ...dbHistory,
      shieldInterceptions: AiopsSentinelService.shieldInterceptionsRing.slice(0, limit),
    };
  }

  startBackgroundLoop(intervalMs: number = 60_000, tokenProvider?: () => string): void {
    if (env.NODE_ENV === 'test' || this.loopTimer) {
      return;
    }
    this.loopTimer = setInterval(() => {
      const token = tokenProvider ? tokenProvider() : undefined;
      void this.runSentinelTick(token).catch(() => {
        // Evita queda do loop em oscilações transitórias de rede
      });
    }, intervalMs);
    this.loopTimer.unref();
  }

  stopBackgroundLoop(): void {
    if (this.loopTimer) {
      clearInterval(this.loopTimer);
      this.loopTimer = null;
    }
  }

  private async verifyServiceRecoveredOutsideTransaction(
    serviceName: string,
    namespace: string
  ): Promise<boolean> {
    const podsRes = await Promise.allSettled([
      this.mcpGateway.queryK8sPods(namespace, `app=${serviceName}`),
    ]);
    if (podsRes[0].status !== 'fulfilled') {
      return true;
    }
    const unhealthyPod = podsRes[0].value.find(
      (p) => !p.isReady || p.status === 'CrashLoopBackOff' || p.lastTerminationExitCode === 137
    );
    return !unhealthyPod;
  }

  private async consumeStreamingTriageFromAiService(
    context: {
      incidentId: string;
      serviceName: string;
      namespace: string;
      severity: IncidentSeverity;
      triggerSource: string;
      triggerMessage: string;
      traceId: string | null;
    },
    m2mToken: string,
    onStep: LiveStepCallback
  ): Promise<AutonomousTriageApiResponse> {
    const response = await fetch(
      `${env.AI_SERVICE_URL.replace(/\/$/, '')}/internal/v1/aiops/triage/stream`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${m2mToken}`,
        },
        body: JSON.stringify(context),
        signal: AbortSignal.timeout(300_000),
      }
    );

    if (!response.ok || !response.body) {
      throw new Error(`Streaming triage HTTP ${response.status}`);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let finalResult: AutonomousTriageApiResponse | null = null;

    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split('\n\n');
      buffer = blocks.pop() ?? '';

      for (const block of blocks) {
        const lines = block.split('\n');
        let eventType = 'MESSAGE';
        let dataJson = '';
        for (const line of lines) {
          if (line.startsWith('event:')) {
            eventType = line.slice(6).trim();
          } else if (line.startsWith('data:')) {
            dataJson += line.slice(5).trim();
          }
        }
        if (!dataJson) {
          continue;
        }
        const parsed = JSON.parse(dataJson) as Record<string, unknown>;
        if (eventType === 'STEP') {
          onStep({
            phase: String(parsed.phase ?? 'AGENT_STEP'),
            actor: String(parsed.actor ?? 'Time SRE'),
            toolName: parsed.toolName ? String(parsed.toolName) : null,
            durationMs: typeof parsed.durationMs === 'number' ? parsed.durationMs : undefined,
            message: String(parsed.message ?? ''),
            timestamp: String(parsed.timestamp ?? new Date().toISOString()),
          });
        } else if (eventType === 'RESULT') {
          finalResult = {
            classification: (parsed.classification as RcaClassification) ?? 'APPLICATION',
            markdownReport: String(parsed.markdownReport ?? ''),
            specialistsConsulted: Array.isArray(parsed.specialistsConsulted)
              ? parsed.specialistsConsulted.map((s) => String(s))
              : [],
            opikTraceId: parsed.opikTraceId ? String(parsed.opikTraceId) : null,
            opikTraceUrl: parsed.opikTraceUrl ? String(parsed.opikTraceUrl) : null,
          };
        } else if (eventType === 'ERROR') {
          throw new Error(String(parsed.error ?? 'Erro no stream de triagem SRE'));
        }
      }
    }

    if (!finalResult) {
      throw new Error('Stream encerrado sem evento RESULT');
    }
    return finalResult;
  }

  private async buildAutonomousRcaOutsideTransaction(
    context: {
      incidentId: string;
      serviceName: string;
      namespace: string;
      severity: IncidentSeverity;
      triggerSource: string;
      triggerMessage: string;
      traceId: string | null;
    },
    m2mToken?: string,
    onStep?: LiveStepCallback
  ): Promise<{
    classification: RcaClassification;
    rootCauseSummary: string;
    fullMarkdownReport: string;
    evidencePayload: Record<string, unknown>;
    suggestedActions: Array<Record<string, unknown>>;
    specialistsConsulted: string[];
    opikTraceId: string | null;
    opikTraceUrl: string | null;
  }> {
    const [podsRes, logsRes, issuesRes] = await Promise.allSettled([
      this.mcpGateway.queryK8sPods(context.namespace, `app=${context.serviceName}`),
      this.mcpGateway.queryLokiLogs(
        `{service_name=~".*${context.serviceName}.*"} |= "error"`,
        15,
        30
      ),
      this.mcpGateway.queryGlitchTipIssues(),
    ]);

    const pods = podsRes.status === 'fulfilled' ? podsRes.value : [];
    const logs = logsRes.status === 'fulfilled' ? logsRes.value : [];
    const exceptions = issuesRes.status === 'fulfilled' ? issuesRes.value : [];

    const oomPod = pods.find(
      (p) => p.lastTerminationExitCode === 137 || p.lastTerminationReason === 'OOMKilled'
    );

    let classification: RcaClassification = oomPod ? 'INFRASTRUCTURE' : 'APPLICATION';
    const rootCauseSummary = oomPod
      ? `Pod ${oomPod.podName} sofreu OOMKilled (ExitCode 137) detectado proativamente pelo Sentinela Always-On.`
      : `Anomalia proativa em ${context.serviceName}: ${context.triggerMessage}`;
    let fullMarkdownReport = `## Laudo Proativo Always-On — ${context.serviceName}\n\n${rootCauseSummary}`;
    let specialistsConsulted: string[] = [];
    let opikTraceId: string | null = null;
    let opikTraceUrl: string | null = null;

    if (m2mToken) {
      try {
        const aiData = onStep
          ? await this.consumeStreamingTriageFromAiService(context, m2mToken, onStep)
          : (
              await axios.post<AutonomousTriageApiResponse>(
                `${env.AI_SERVICE_URL}/internal/v1/aiops/triage`,
                context,
                {
                  headers: { Authorization: `Bearer ${m2mToken}` },
                  timeout: 300_000,
                }
              )
            ).data;

        classification = aiData.classification;
        fullMarkdownReport = aiData.markdownReport;
        specialistsConsulted = aiData.specialistsConsulted;
        opikTraceId = aiData.opikTraceId ?? null;
        opikTraceUrl = aiData.opikTraceUrl ?? null;
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'Indisponibilidade transitória';
        onStep?.({
          phase: 'FALLBACK_DETERMINISTIC',
          actor: 'Sentinela Always-On',
          toolName: null,
          message: `Usando laudo determinístico local (${msg}).`,
          timestamp: new Date().toISOString(),
        });
      }
    }

    const suggestedActions: Array<Record<string, unknown>> = oomPod
      ? [
          {
            actionId: 'act_alwayson_restart',
            actionType: 'K8S_DEPLOYMENT_RESTART',
            title: `Reiniciar Deployment ${context.serviceName}`,
            description: 'Ação preparada proativamente pelo Time SRE aguardando aprovação humana.',
            commandPreview: `kubectl rollout restart deployment/${context.serviceName} -n ${context.namespace}`,
            riskLevel: 'LOW',
            requiresConfirmation: true,
            payloadParameters: {
              deployment: context.serviceName,
              namespace: context.namespace,
            },
          },
        ]
      : [];

    return {
      classification,
      rootCauseSummary,
      fullMarkdownReport,
      evidencePayload: {
        pods,
        logStreams: logs.length,
        exceptionsCount: exceptions.length,
        specialistsConsulted,
        opikTraceId,
        opikTraceUrl,
      },
      suggestedActions,
      specialistsConsulted,
      opikTraceId,
      opikTraceUrl,
    };
  }
}
