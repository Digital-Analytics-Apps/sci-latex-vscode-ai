import { Prisma, PrismaClient } from '@prisma/client';
import { prisma } from '../db/prisma';
import {
  AiopsInboxLedgerItem,
  AiopsOutboxLedgerItem,
  AiopsTimerLedgerItem,
  IncidentSeverity,
  IncidentStatus,
  RcaClassification,
} from '../modules/admin/aiops/aiops.schemas';

export class AiopsConcurrencyConflictError extends Error {
  constructor(incidentId: string, expectedVersion: number) {
    super(
      `Conflito de concorrência otimista (OCC) no incidente ${incidentId}: versão esperada ${expectedVersion} já foi modificada.`
    );
    this.name = 'AiopsConcurrencyConflictError';
  }
}

export interface EnqueueAiopsEventInput {
  idempotencyKey: string;
  entityKey: string;
  incidentId?: string | null;
  eventType: 'ALERT_TRIGGERED' | 'POST_MITIGATION_CHECK';
  payload: Record<string, unknown>;
  expectedGeneration?: number | null;
  availableAt?: Date;
}

export interface EnqueueAiopsEventResult {
  accepted: boolean;
  duplicate: boolean;
  eventId?: string;
}

export interface ClaimedAiopsInboxEvent {
  id: string;
  idempotencyKey: string;
  entityKey: string;
  incidentId: string | null;
  eventType: string;
  payload: Record<string, unknown>;
  expectedGeneration: number | null;
  attempts: number;
}

export interface AiopsIncidentSnapshot {
  id: string;
  serviceName: string;
  namespace: string;
  severity: IncidentSeverity;
  status: IncidentStatus;
  triggerSource: string;
  triggerMessage: string;
  traceId: string | null;
  version: number;
  stageGeneration: number;
  followupsInStage: number;
  detectedAt: Date;
  resolvedAt: Date | null;
}

export interface CommitAiopsTurnInput {
  inboxEventId: string;
  incidentId: string;
  expectedVersion: number;
  nextStatus: IncidentStatus;
  incrementStageGeneration: boolean;
  nextFollowupsInStage: number;
  resolvedAt?: Date | null;
  rcaReport?: {
    classification: RcaClassification;
    rootCauseSummary: string;
    fullMarkdownReport: string;
    evidencePayload: Record<string, unknown>;
    suggestedActions: Array<Record<string, unknown>>;
  };
  nextTimer?: {
    expectedGeneration: number;
    reason: string;
    fireAt: Date;
    payload?: Record<string, unknown>;
  };
  outboxMessage?: {
    idempotencyKey: string;
    channel: string;
    payload: Record<string, unknown>;
  };
}

export interface AiopsSentinelMetrics {
  pendingInbox: number;
  processingInbox: number;
  scheduledTimers: number;
  pendingOutbox: number;
}

export interface IAiopsAlwaysOnRepository {
  hasRecentActiveIncidentWithinCooldown(serviceName: string, cooldownSince: Date): Promise<boolean>;
  enqueueInboxEvent(input: EnqueueAiopsEventInput): Promise<EnqueueAiopsEventResult>;
  claimNextPendingEvent(
    workerId: string,
    leaseDurationMs: number,
    now: Date
  ): Promise<ClaimedAiopsInboxEvent | null>;
  markEventSkippedStale(eventId: string, now: Date): Promise<void>;
  findOrCreateOpenIncident(input: {
    serviceName: string;
    namespace: string;
    severity: IncidentSeverity;
    triggerSource: string;
    triggerMessage: string;
    traceId?: string | null;
  }): Promise<AiopsIncidentSnapshot>;
  getIncidentById(incidentId: string): Promise<AiopsIncidentSnapshot | null>;
  commitIncidentTurnAtomically(
    input: CommitAiopsTurnInput
  ): Promise<{ newVersion: number; newGeneration: number }>;
  schedulePostMitigationCheck(
    incidentId: string,
    delayMinutes: number,
    now: Date
  ): Promise<{ scheduled: boolean; expectedGeneration: number }>;
  promoteDueTimersToInbox(now: Date): Promise<number>;
  flushPendingOutbox(
    limit: number,
    now: Date
  ): Promise<
    Array<{ id: string; incidentId: string; channel: string; payload: Record<string, unknown> }>
  >;
  getQueueMetrics(): Promise<AiopsSentinelMetrics>;
  getLedgerHistory(limit: number): Promise<{
    inboxEvents: AiopsInboxLedgerItem[];
    timers: AiopsTimerLedgerItem[];
    outboxMessages: AiopsOutboxLedgerItem[];
  }>;
}

export class PrismaAiopsAlwaysOnRepository implements IAiopsAlwaysOnRepository {
  constructor(private readonly db: PrismaClient = prisma) {}

  async hasRecentActiveIncidentWithinCooldown(
    serviceName: string,
    cooldownSince: Date
  ): Promise<boolean> {
    const count = await this.db.aiopsIncident.count({
      where: {
        serviceName,
        status: { in: ['OPEN', 'INVESTIGATING'] },
        detectedAt: { gte: cooldownSince },
      },
    });
    return count > 0;
  }

  async enqueueInboxEvent(input: EnqueueAiopsEventInput): Promise<EnqueueAiopsEventResult> {
    try {
      const created = await this.db.aiopsEventInbox.create({
        data: {
          idempotencyKey: input.idempotencyKey,
          entityKey: input.entityKey,
          incidentId: input.incidentId ?? null,
          eventType: input.eventType,
          payload: input.payload as Prisma.InputJsonValue,
          expectedGeneration: input.expectedGeneration ?? null,
          availableAt: input.availableAt ?? new Date(),
        },
      });
      return { accepted: true, duplicate: false, eventId: created.id };
    } catch (err: unknown) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        return { accepted: false, duplicate: true };
      }
      throw err;
    }
  }

  async claimNextPendingEvent(
    workerId: string,
    leaseDurationMs: number,
    now: Date
  ): Promise<ClaimedAiopsInboxEvent | null> {
    // Fase A (1ms, compatível com PgBouncer Transaction Mode):
    // Recupera primeiro o próximo candidato livre cuja entidade não esteja travada por outro worker
    const candidates = await this.db.aiopsEventInbox.findMany({
      where: {
        OR: [
          { status: 'PENDING', availableAt: { lte: now } },
          { status: 'PROCESSING', lockedUntil: { lte: now } },
        ],
      },
      orderBy: [{ availableAt: 'asc' }, { createdAt: 'asc' }],
      take: 10,
    });

    for (const candidate of candidates) {
      const activeEntityLock = await this.db.aiopsEventInbox.count({
        where: {
          entityKey: candidate.entityKey,
          status: 'PROCESSING',
          lockedUntil: { gt: now },
          id: { not: candidate.id },
        },
      });
      if (activeEntityLock > 0) {
        continue;
      }

      const lockedUntil = new Date(now.getTime() + leaseDurationMs);
      const updated = await this.db.aiopsEventInbox.updateMany({
        where: {
          id: candidate.id,
          OR: [{ status: 'PENDING' }, { status: 'PROCESSING', lockedUntil: { lte: now } }],
        },
        data: {
          status: 'PROCESSING',
          lockedBy: workerId,
          lockedUntil,
          attempts: { increment: 1 },
        },
      });

      if (updated.count === 1) {
        return {
          id: candidate.id,
          idempotencyKey: candidate.idempotencyKey,
          entityKey: candidate.entityKey,
          incidentId: candidate.incidentId,
          eventType: candidate.eventType,
          payload: (candidate.payload ?? {}) as Record<string, unknown>,
          expectedGeneration: candidate.expectedGeneration,
          attempts: candidate.attempts + 1,
        };
      }
    }

    return null;
  }

  async markEventSkippedStale(eventId: string, now: Date): Promise<void> {
    await this.db.aiopsEventInbox.update({
      where: { id: eventId },
      data: {
        status: 'SKIPPED_STALE',
        lockedUntil: null,
        processedAt: now,
      },
    });
  }

  async findOrCreateOpenIncident(input: {
    serviceName: string;
    namespace: string;
    severity: IncidentSeverity;
    triggerSource: string;
    triggerMessage: string;
    traceId?: string | null;
  }): Promise<AiopsIncidentSnapshot> {
    const existing = await this.db.aiopsIncident.findFirst({
      where: {
        serviceName: input.serviceName,
        namespace: input.namespace,
        status: { in: ['OPEN', 'INVESTIGATING'] },
      },
      orderBy: { detectedAt: 'desc' },
    });

    if (existing) {
      return existing as AiopsIncidentSnapshot;
    }

    const created = await this.db.aiopsIncident.create({
      data: {
        serviceName: input.serviceName,
        namespace: input.namespace,
        severity: input.severity,
        status: 'OPEN',
        triggerSource: input.triggerSource,
        triggerMessage: input.triggerMessage,
        traceId: input.traceId ?? null,
      },
    });
    return created as AiopsIncidentSnapshot;
  }

  async getIncidentById(incidentId: string): Promise<AiopsIncidentSnapshot | null> {
    const row = await this.db.aiopsIncident.findUnique({
      where: { id: incidentId },
    });
    return (row as AiopsIncidentSnapshot | null) ?? null;
  }

  async commitIncidentTurnAtomically(
    input: CommitAiopsTurnInput
  ): Promise<{ newVersion: number; newGeneration: number }> {
    return this.db.$transaction(async (tx) => {
      const current = await tx.aiopsIncident.findUnique({
        where: { id: input.incidentId },
      });
      if (!current || current.version !== input.expectedVersion) {
        throw new AiopsConcurrencyConflictError(input.incidentId, input.expectedVersion);
      }

      const newVersion = input.expectedVersion + 1;
      const newGeneration = input.incrementStageGeneration
        ? current.stageGeneration + 1
        : current.stageGeneration;

      const occRes = await tx.aiopsIncident.updateMany({
        where: {
          id: input.incidentId,
          version: input.expectedVersion,
        },
        data: {
          status: input.nextStatus,
          version: newVersion,
          stageGeneration: newGeneration,
          followupsInStage: input.nextFollowupsInStage,
          ...(input.resolvedAt !== undefined ? { resolvedAt: input.resolvedAt } : {}),
        },
      });

      if (occRes.count === 0) {
        throw new AiopsConcurrencyConflictError(input.incidentId, input.expectedVersion);
      }

      if (input.incrementStageGeneration) {
        await tx.aiopsTimer.updateMany({
          where: {
            incidentId: input.incidentId,
            status: 'SCHEDULED',
            expectedGeneration: { lt: newGeneration },
          },
          data: { status: 'CANCELLED' },
        });
      }

      if (input.rcaReport) {
        await tx.aiopsRcaReport.create({
          data: {
            incidentId: input.incidentId,
            classification: input.rcaReport.classification,
            rootCauseSummary: input.rcaReport.rootCauseSummary,
            fullMarkdownReport: input.rcaReport.fullMarkdownReport,
            evidencePayload: input.rcaReport.evidencePayload as Prisma.InputJsonValue,
            suggestedActions: input.rcaReport.suggestedActions as Prisma.InputJsonValue,
          },
        });
      }

      if (input.nextTimer) {
        await tx.aiopsTimer.create({
          data: {
            incidentId: input.incidentId,
            expectedGeneration: input.nextTimer.expectedGeneration,
            reason: input.nextTimer.reason,
            fireAt: input.nextTimer.fireAt,
            payload: (input.nextTimer.payload ?? {}) as Prisma.InputJsonValue,
          },
        });
      }

      if (input.outboxMessage) {
        await tx.aiopsOutbox.upsert({
          where: { idempotencyKey: input.outboxMessage.idempotencyKey },
          update: {},
          create: {
            idempotencyKey: input.outboxMessage.idempotencyKey,
            incidentId: input.incidentId,
            channel: input.outboxMessage.channel,
            payload: input.outboxMessage.payload as Prisma.InputJsonValue,
          },
        });
      }

      await tx.aiopsEventInbox.update({
        where: { id: input.inboxEventId },
        data: {
          status: 'PROCESSED',
          lockedUntil: null,
          processedAt: new Date(),
        },
      });

      return { newVersion, newGeneration };
    });
  }

  async schedulePostMitigationCheck(
    incidentId: string,
    delayMinutes: number,
    now: Date
  ): Promise<{ scheduled: boolean; expectedGeneration: number }> {
    return this.db.$transaction(async (tx) => {
      const incident = await tx.aiopsIncident.findUnique({
        where: { id: incidentId },
      });
      if (!incident) {
        return { scheduled: false, expectedGeneration: 0 };
      }

      const nextGeneration = incident.stageGeneration + 1;
      const nextVersion = incident.version + 1;

      const updated = await tx.aiopsIncident.updateMany({
        where: { id: incidentId, version: incident.version },
        data: {
          status: 'MITIGATED',
          version: nextVersion,
          stageGeneration: nextGeneration,
          followupsInStage: 0,
        },
      });

      if (updated.count === 0) {
        throw new AiopsConcurrencyConflictError(incidentId, incident.version);
      }

      await tx.aiopsTimer.updateMany({
        where: { incidentId, status: 'SCHEDULED' },
        data: { status: 'CANCELLED' },
      });

      const fireAt = new Date(now.getTime() + delayMinutes * 60_000);
      await tx.aiopsTimer.create({
        data: {
          incidentId,
          expectedGeneration: nextGeneration,
          reason: `Verificar estabilização pós-mitigação após ${delayMinutes} minutos`,
          fireAt,
          payload: { checkType: 'POST_MITIGATION_HEAL_VALIDATION' },
        },
      });

      return { scheduled: true, expectedGeneration: nextGeneration };
    });
  }

  async promoteDueTimersToInbox(now: Date): Promise<number> {
    const dueTimers = await this.db.aiopsTimer.findMany({
      where: {
        status: 'SCHEDULED',
        fireAt: { lte: now },
      },
      orderBy: { fireAt: 'asc' },
      take: 50,
    });

    let promoted = 0;
    for (const timer of dueTimers) {
      await this.db.$transaction(async (tx) => {
        const claimed = await tx.aiopsTimer.updateMany({
          where: { id: timer.id, status: 'SCHEDULED' },
          data: { status: 'FIRED' },
        });
        if (claimed.count === 1) {
          await tx.aiopsEventInbox.upsert({
            where: { idempotencyKey: `timer:fire:${timer.id}` },
            update: {},
            create: {
              idempotencyKey: `timer:fire:${timer.id}`,
              entityKey: `incident:${timer.incidentId}`,
              incidentId: timer.incidentId,
              eventType: 'POST_MITIGATION_CHECK',
              payload: {
                timerId: timer.id,
                reason: timer.reason,
              } as Prisma.InputJsonValue,
              expectedGeneration: timer.expectedGeneration,
              availableAt: now,
            },
          });
          promoted += 1;
        }
      });
    }

    return promoted;
  }

  async flushPendingOutbox(
    limit: number,
    now: Date
  ): Promise<
    Array<{ id: string; incidentId: string; channel: string; payload: Record<string, unknown> }>
  > {
    const pending = await this.db.aiopsOutbox.findMany({
      where: { status: 'PENDING' },
      orderBy: { createdAt: 'asc' },
      take: limit,
    });

    const delivered: Array<{
      id: string;
      incidentId: string;
      channel: string;
      payload: Record<string, unknown>;
    }> = [];

    for (const item of pending) {
      const marked = await this.db.aiopsOutbox.updateMany({
        where: { id: item.id, status: 'PENDING' },
        data: { status: 'SENT', sentAt: now, attempts: { increment: 1 } },
      });
      if (marked.count === 1) {
        delivered.push({
          id: item.id,
          incidentId: item.incidentId,
          channel: item.channel,
          payload: (item.payload ?? {}) as Record<string, unknown>,
        });
      }
    }

    return delivered;
  }

  async getQueueMetrics(): Promise<AiopsSentinelMetrics> {
    const [pendingInbox, processingInbox, scheduledTimers, pendingOutbox] = await Promise.all([
      this.db.aiopsEventInbox.count({ where: { status: 'PENDING' } }),
      this.db.aiopsEventInbox.count({ where: { status: 'PROCESSING' } }),
      this.db.aiopsTimer.count({ where: { status: 'SCHEDULED' } }),
      this.db.aiopsOutbox.count({ where: { status: 'PENDING' } }),
    ]);

    return {
      pendingInbox,
      processingInbox,
      scheduledTimers,
      pendingOutbox,
    };
  }

  async getLedgerHistory(limit: number): Promise<{
    inboxEvents: AiopsInboxLedgerItem[];
    timers: AiopsTimerLedgerItem[];
    outboxMessages: AiopsOutboxLedgerItem[];
  }> {
    const [inboxRows, timerRows, outboxRows] = await Promise.all([
      this.db.aiopsEventInbox.findMany({
        orderBy: { createdAt: 'desc' },
        take: limit,
      }),
      this.db.aiopsTimer.findMany({
        orderBy: { createdAt: 'desc' },
        take: limit,
        include: {
          incident: {
            select: { serviceName: true },
          },
        },
      }),
      this.db.aiopsOutbox.findMany({
        orderBy: { createdAt: 'desc' },
        take: limit,
      }),
    ]);

    return {
      inboxEvents: inboxRows.map((row) => {
        const payloadObj = (row.payload ?? {}) as Record<string, unknown>;
        const msg =
          typeof payloadObj.triggerMessage === 'string'
            ? payloadObj.triggerMessage
            : typeof payloadObj.reason === 'string'
              ? payloadObj.reason
              : row.eventType;
        return {
          id: row.id,
          idempotencyKey: row.idempotencyKey,
          entityKey: row.entityKey,
          incidentId: row.incidentId,
          eventType: row.eventType,
          status: row.status,
          attempts: row.attempts,
          lockedBy: row.lockedBy,
          expectedGeneration: row.expectedGeneration,
          payloadSummary: msg,
          createdAt: row.createdAt.toISOString(),
          processedAt: row.processedAt?.toISOString() ?? null,
        };
      }),
      timers: timerRows.map((timer) => ({
        id: timer.id,
        incidentId: timer.incidentId,
        serviceName: timer.incident.serviceName,
        expectedGeneration: timer.expectedGeneration,
        reason: timer.reason,
        status: timer.status,
        fireAt: timer.fireAt.toISOString(),
        createdAt: timer.createdAt.toISOString(),
      })),
      outboxMessages: outboxRows.map((out) => ({
        id: out.id,
        idempotencyKey: out.idempotencyKey,
        incidentId: out.incidentId,
        channel: out.channel,
        status: out.status,
        attempts: out.attempts,
        createdAt: out.createdAt.toISOString(),
        sentAt: out.sentAt?.toISOString() ?? null,
      })),
    };
  }
}
