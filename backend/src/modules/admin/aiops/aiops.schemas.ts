import { z } from 'zod';

export const IncidentSeveritySchema = z.enum(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']);
export const IncidentStatusSchema = z.enum(['OPEN', 'INVESTIGATING', 'MITIGATED', 'RESOLVED']);
export const RcaClassificationSchema = z.enum(['INFRASTRUCTURE', 'APPLICATION', 'HYBRID']);

// -------------------------------------------------------------
// INCIDENT SCHEMAS
// -------------------------------------------------------------

export const AiopsIncidentItemSchema = z.object({
  id: z.string().uuid(),
  serviceName: z.string(),
  namespace: z.string(),
  severity: IncidentSeveritySchema,
  status: IncidentStatusSchema,
  triggerSource: z.string(),
  triggerMessage: z.string(),
  traceId: z.string().nullable().optional(),
  detectedAt: z.string().datetime(),
  resolvedAt: z.string().datetime().nullable().optional(),
  version: z.number().optional(),
  stageGeneration: z.number().optional(),
  followupsInStage: z.number().optional(),
  latestClassification: RcaClassificationSchema.nullable().optional(),
  specialistsConsulted: z.array(z.string()).default([]),
  opikTraceId: z.string().nullable().optional(),
  opikTraceUrl: z.string().nullable().optional(),
});

export const AiopsIncidentListQuerySchema = z.object({
  status: IncidentStatusSchema.optional(),
  severity: IncidentSeveritySchema.optional(),
  serviceName: z.string().optional(),
  triggerSource: z.string().optional(),
  search: z.string().optional(),
  limit: z.coerce.number().min(1).max(100).default(20),
  page: z.coerce.number().min(1).default(1),
});

export const AiopsIncidentListResponseSchema = z.object({
  incidents: z.array(AiopsIncidentItemSchema),
  total: z.number(),
  page: z.number(),
  limit: z.number(),
});

// -------------------------------------------------------------
// RCA REPORT & DOSSIER TIMELINE SCHEMAS
// -------------------------------------------------------------

export const AiopsRcaSuggestedActionSchema = z.object({
  actionId: z.string(),
  actionType: z.string(),
  title: z.string(),
  description: z.string(),
  commandPreview: z.string(),
  riskLevel: z.enum(['LOW', 'MEDIUM', 'HIGH']),
  requiresConfirmation: z.boolean().default(true),
  payloadParameters: z.record(z.unknown()),
});

export const AiopsRcaReportResponseSchema = z.object({
  id: z.string().uuid(),
  incidentId: z.string().uuid(),
  classification: RcaClassificationSchema,
  rootCauseSummary: z.string(),
  fullMarkdownReport: z.string(),
  evidencePayload: z.record(z.unknown()),
  suggestedActions: z.array(AiopsRcaSuggestedActionSchema),
  createdAt: z.string().datetime(),
});

export const AiopsInboxLedgerItemSchema = z.object({
  id: z.string(),
  idempotencyKey: z.string(),
  entityKey: z.string(),
  incidentId: z.string().nullable(),
  eventType: z.string(),
  status: z.enum(['PENDING', 'PROCESSING', 'PROCESSED', 'SKIPPED_STALE', 'DEAD_LETTER']),
  attempts: z.number(),
  lockedBy: z.string().nullable(),
  expectedGeneration: z.number().nullable(),
  payloadSummary: z.string(),
  createdAt: z.string().datetime(),
  processedAt: z.string().datetime().nullable(),
});

export const AiopsTimerLedgerItemSchema = z.object({
  id: z.string(),
  incidentId: z.string(),
  serviceName: z.string().optional(),
  expectedGeneration: z.number(),
  reason: z.string(),
  status: z.enum(['SCHEDULED', 'FIRED', 'CANCELLED']),
  fireAt: z.string().datetime(),
  createdAt: z.string().datetime(),
});

export const AiopsOutboxLedgerItemSchema = z.object({
  id: z.string(),
  idempotencyKey: z.string(),
  incidentId: z.string(),
  channel: z.string(),
  status: z.enum(['PENDING', 'SENT', 'FAILED']),
  attempts: z.number(),
  createdAt: z.string().datetime(),
  sentAt: z.string().datetime().nullable(),
});

export const AiopsShieldInterceptionItemSchema = z.object({
  id: z.string(),
  shieldType: z.enum(['IDEMPOTENCY_DUPLICATE', 'ALERT_STORM_COOLDOWN', 'STALE_GENERATION_GATE']),
  idempotencyKey: z.string(),
  serviceName: z.string(),
  reason: z.string(),
  interceptedAt: z.string().datetime(),
});

export const AiopsActionAuditItemSchema = z.object({
  id: z.string().uuid(),
  executedByEmail: z.string(),
  actionType: z.string(),
  targetResource: z.string(),
  executionStatus: z.string(),
  aiRationale: z.string(),
  executedAt: z.string().datetime(),
});

export const AiopsIncidentDetailResponseSchema = AiopsIncidentItemSchema.extend({
  rcaReports: z.array(AiopsRcaReportResponseSchema),
  inboxEvents: z.array(AiopsInboxLedgerItemSchema).default([]),
  timers: z.array(AiopsTimerLedgerItemSchema).default([]),
  actionAudits: z.array(AiopsActionAuditItemSchema).default([]),
});

// -------------------------------------------------------------
// CHAT SCHEMAS
// -------------------------------------------------------------

export const AiopsChatSendRequestSchema = z.object({
  incidentId: z.string().uuid().optional(),
  serviceContext: z.string().optional(),
  content: z.string().min(1, 'A mensagem não pode ser vazia.'),
});

export const AiopsChatHistoryQuerySchema = z.object({
  incidentId: z.string().uuid().optional(),
  limit: z.coerce.number().min(1).max(100).default(50),
});

export const AiopsChatMessageResponseSchema = z.object({
  id: z.string(),
  incidentId: z.string().uuid().nullable().optional(),
  userId: z.string(),
  role: z.enum(['user', 'assistant', 'system']),
  content: z.string(),
  toolCalls: z.record(z.unknown()).nullable().optional(),
  createdAt: z.string(),
  specialistsConsulted: z.array(z.string()).optional(),
  opikTraceId: z.string().nullable().optional(),
  opikTraceUrl: z.string().nullable().optional(),
});

export const AiopsChatHistoryResponseSchema = z.array(AiopsChatMessageResponseSchema);

// -------------------------------------------------------------
// ACTION EXECUTION & AUDIT SCHEMAS (HUMAN-IN-THE-LOOP)
// -------------------------------------------------------------

export const AiopsActionExecutionRequestSchema = z.object({
  incidentId: z.string().uuid().optional(),
  actionType: z.enum([
    'K8S_DEPLOYMENT_RESTART',
    'K8S_DEPLOYMENT_SCALE',
    'K8S_POD_DELETE',
    'CACHE_FLUSH_REDIS',
  ]),
  targetResource: z.string().min(1),
  parameters: z.record(z.unknown()).default({}),
  userConfirmation: z.literal(true, {
    errorMap: () => ({ message: 'A confirmação explícita do administrador é obrigatória.' }),
  }),
});

export const AiopsActionExecutionResponseSchema = z.object({
  auditId: z.string().uuid(),
  actionType: z.string(),
  targetResource: z.string(),
  executionStatus: z.enum(['SUCCESS', 'FAILED', 'REJECTED']),
  message: z.string(),
  executedAt: z.string().datetime(),
  postMitigationTimerScheduled: z.boolean().optional(),
});

// -------------------------------------------------------------
// ALWAYS-ON SENTINEL, STREAMING & LEDGER SCHEMAS (ADR-020)
// -------------------------------------------------------------

export const AiopsAlertWebhookRequestSchema = z.object({
  idempotencyKey: z.string().min(3),
  serviceName: z.string().min(1),
  namespace: z.string().default('production'),
  severity: IncidentSeveritySchema.default('HIGH'),
  triggerSource: z.enum(['PROMETHEUS_ALERT', 'LOKI_ERROR', 'GLITCHTIP_ISSUE', 'PASSIVE_SENTINEL']),
  triggerMessage: z.string().min(1),
  traceId: z.string().nullable().optional(),
});

export const AiopsAlertWebhookResponseSchema = z.object({
  accepted: z.boolean(),
  outcome: z.enum(['ENQUEUED', 'DUPLICATE_IGNORED', 'COOLDOWN_SKIPPED']),
  eventId: z.string().uuid().optional(),
});

export const AiopsSimulateAlertRequestSchema = z.object({
  preset: z
    .enum(['POSTGRES_POOL', 'COMPILER_OOM', 'BACKEND_LATENCY', 'DUPLICATE_SHIELD_TEST'])
    .default('POSTGRES_POOL'),
});

export const AiopsSentinelStatusResponseSchema = z.object({
  pendingInbox: z.number(),
  processingInbox: z.number(),
  scheduledTimers: z.number(),
  pendingOutbox: z.number(),
  cooldownWindowMinutes: z.number(),
  maxFollowupsPerStage: z.number(),
});

export const AiopsLiveStepEventSchema = z.object({
  phase: z.string(),
  actor: z.string(),
  toolName: z.string().nullable().optional(),
  durationMs: z.number().optional(),
  message: z.string(),
  timestamp: z.string(),
});

export const AiopsSentinelTickResponseSchema = z.object({
  passiveAnomaliesEnqueued: z.number(),
  timersPromoted: z.number(),
  inboxOutcome: z.enum([
    'EMPTY',
    'INVESTIGATED',
    'AUTO_RESOLVED',
    'RECHECK_SCHEDULED',
    'GUARDRAIL_STOPPED',
    'SKIPPED_STALE',
  ]),
  outboxFlushed: z.number(),
  incidentId: z.string().uuid().nullable().optional(),
  serviceName: z.string().nullable().optional(),
  specialistsConsulted: z.array(z.string()).optional(),
  opikTraceId: z.string().nullable().optional(),
  opikTraceUrl: z.string().nullable().optional(),
  durationMs: z.number().optional(),
});

export const AiopsSentinelLedgerQuerySchema = z.object({
  limit: z.coerce.number().min(1).max(100).default(40),
});

export const AiopsSentinelLedgerResponseSchema = z.object({
  inboxEvents: z.array(AiopsInboxLedgerItemSchema),
  timers: z.array(AiopsTimerLedgerItemSchema),
  outboxMessages: z.array(AiopsOutboxLedgerItemSchema),
  shieldInterceptions: z.array(AiopsShieldInterceptionItemSchema),
});

export type IncidentSeverity = z.infer<typeof IncidentSeveritySchema>;
export type IncidentStatus = z.infer<typeof IncidentStatusSchema>;
export type RcaClassification = z.infer<typeof RcaClassificationSchema>;
export type AiopsIncidentItem = z.infer<typeof AiopsIncidentItemSchema>;
export type AiopsRcaSuggestedAction = z.infer<typeof AiopsRcaSuggestedActionSchema>;
export type AiopsIncidentListQuery = z.infer<typeof AiopsIncidentListQuerySchema>;
export type AiopsIncidentListResponse = z.infer<typeof AiopsIncidentListResponseSchema>;
export type AiopsRcaReportResponse = z.infer<typeof AiopsRcaReportResponseSchema>;
export type AiopsInboxLedgerItem = z.infer<typeof AiopsInboxLedgerItemSchema>;
export type AiopsTimerLedgerItem = z.infer<typeof AiopsTimerLedgerItemSchema>;
export type AiopsOutboxLedgerItem = z.infer<typeof AiopsOutboxLedgerItemSchema>;
export type AiopsShieldInterceptionItem = z.infer<typeof AiopsShieldInterceptionItemSchema>;
export type AiopsActionAuditItem = z.infer<typeof AiopsActionAuditItemSchema>;
export type AiopsIncidentDetailResponse = z.infer<typeof AiopsIncidentDetailResponseSchema>;
export type AiopsChatSendRequest = z.infer<typeof AiopsChatSendRequestSchema>;
export type AiopsChatHistoryQuery = z.infer<typeof AiopsChatHistoryQuerySchema>;
export type AiopsChatMessageResponse = z.infer<typeof AiopsChatMessageResponseSchema>;
export type AiopsChatHistoryResponse = z.infer<typeof AiopsChatHistoryResponseSchema>;
export type AiopsActionExecutionRequest = z.infer<typeof AiopsActionExecutionRequestSchema>;
export type AiopsActionExecutionResponse = z.infer<typeof AiopsActionExecutionResponseSchema>;
export type AiopsAlertWebhookRequest = z.infer<typeof AiopsAlertWebhookRequestSchema>;
export type AiopsAlertWebhookResponse = z.infer<typeof AiopsAlertWebhookResponseSchema>;
export type AiopsSimulateAlertRequest = z.infer<typeof AiopsSimulateAlertRequestSchema>;
export type AiopsSentinelStatusResponse = z.infer<typeof AiopsSentinelStatusResponseSchema>;
export type AiopsLiveStepEvent = z.infer<typeof AiopsLiveStepEventSchema>;
export type AiopsSentinelTickResponse = z.infer<typeof AiopsSentinelTickResponseSchema>;
export type AiopsSentinelLedgerQuery = z.infer<typeof AiopsSentinelLedgerQuerySchema>;
export type AiopsSentinelLedgerResponse = z.infer<typeof AiopsSentinelLedgerResponseSchema>;
