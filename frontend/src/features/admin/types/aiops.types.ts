export type IncidentSeverity = 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
export type IncidentStatus = 'OPEN' | 'INVESTIGATING' | 'MITIGATED' | 'RESOLVED';
export type RcaClassification = 'INFRASTRUCTURE' | 'APPLICATION' | 'HYBRID';
export type AuditActionStatus = 'SUCCESS' | 'FAILED' | 'REJECTED';
export type AiopsSimulatePreset =
  | 'POSTGRES_POOL'
  | 'COMPILER_OOM'
  | 'BACKEND_LATENCY'
  | 'DUPLICATE_SHIELD_TEST';

export interface AiopsIncidentItem {
  id: string;
  serviceName: string;
  namespace: string;
  severity: IncidentSeverity;
  status: IncidentStatus;
  triggerSource: string;
  triggerMessage: string;
  traceId?: string | null;
  detectedAt: string;
  resolvedAt?: string | null;
  version?: number;
  stageGeneration?: number;
  followupsInStage?: number;
  latestClassification?: RcaClassification | null;
  specialistsConsulted?: string[];
  opikTraceId?: string | null;
  opikTraceUrl?: string | null;
}

export interface AiopsIncidentListResponse {
  incidents: AiopsIncidentItem[];
  total: number;
  page: number;
  limit: number;
}

export interface AiopsRcaSuggestedAction {
  actionId: string;
  actionType: string;
  title: string;
  description: string;
  commandPreview: string;
  riskLevel: 'LOW' | 'MEDIUM' | 'HIGH';
  requiresConfirmation: boolean;
  payloadParameters: Record<string, unknown>;
}

export interface AiopsRcaReport {
  id: string;
  incidentId: string;
  classification: RcaClassification;
  rootCauseSummary: string;
  fullMarkdownReport: string;
  evidencePayload: Record<string, unknown>;
  suggestedActions: AiopsRcaSuggestedAction[];
  createdAt: string;
}

export interface AiopsInboxLedgerItem {
  id: string;
  idempotencyKey: string;
  entityKey: string;
  incidentId: string | null;
  eventType: string;
  status: 'PENDING' | 'PROCESSING' | 'PROCESSED' | 'SKIPPED_STALE' | 'DEAD_LETTER';
  attempts: number;
  lockedBy: string | null;
  expectedGeneration: number | null;
  payloadSummary: string;
  createdAt: string;
  processedAt: string | null;
}

export interface AiopsTimerLedgerItem {
  id: string;
  incidentId: string;
  serviceName?: string;
  expectedGeneration: number;
  reason: string;
  status: 'SCHEDULED' | 'FIRED' | 'CANCELLED';
  fireAt: string;
  createdAt: string;
}

export interface AiopsOutboxLedgerItem {
  id: string;
  idempotencyKey: string;
  incidentId: string;
  channel: string;
  status: 'PENDING' | 'SENT' | 'FAILED';
  attempts: number;
  createdAt: string;
  sentAt: string | null;
}

export interface AiopsShieldInterceptionItem {
  id: string;
  shieldType: 'IDEMPOTENCY_DUPLICATE' | 'ALERT_STORM_COOLDOWN' | 'STALE_GENERATION_GATE';
  idempotencyKey: string;
  serviceName: string;
  reason: string;
  interceptedAt: string;
}

export interface AiopsActionAuditItem {
  id: string;
  executedByEmail: string;
  actionType: string;
  targetResource: string;
  executionStatus: string;
  aiRationale: string;
  executedAt: string;
}

export interface AiopsIncidentDetailResponse extends AiopsIncidentItem {
  rcaReports: AiopsRcaReport[];
  inboxEvents?: AiopsInboxLedgerItem[];
  timers?: AiopsTimerLedgerItem[];
  actionAudits?: AiopsActionAuditItem[];
}

export interface AiopsChatSendRequest {
  incidentId?: string;
  serviceContext?: string;
  content: string;
}

export interface AiopsChatMessage {
  id: string;
  incidentId?: string | null;
  userId: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  toolCalls?: Record<string, unknown> | null;
  createdAt: string;
}

export interface AiopsChatResponse {
  message: string;
  rcaSummary?: string;
  suggestedActions?: AiopsRcaSuggestedAction[];
  specialistsConsulted?: string[];
  opikTraceId?: string | null;
  opikTraceUrl?: string | null;
}

export interface AiopsActionExecutionRequest {
  incidentId?: string;
  actionType:
    | 'K8S_DEPLOYMENT_RESTART'
    | 'K8S_DEPLOYMENT_SCALE'
    | 'K8S_POD_DELETE'
    | 'CACHE_FLUSH_REDIS';
  targetResource: string;
  parameters?: Record<string, unknown>;
  userConfirmation: true;
}

export interface AiopsActionExecutionResponse {
  auditId: string;
  actionType: string;
  targetResource: string;
  executionStatus: AuditActionStatus;
  message: string;
  executedAt: string;
  postMitigationTimerScheduled?: boolean;
}

export type AiopsSentinelInboxOutcome =
  | 'EMPTY'
  | 'INVESTIGATED'
  | 'AUTO_RESOLVED'
  | 'RECHECK_SCHEDULED'
  | 'GUARDRAIL_STOPPED'
  | 'SKIPPED_STALE';

export interface AiopsSentinelStatus {
  pendingInbox: number;
  processingInbox: number;
  scheduledTimers: number;
  pendingOutbox: number;
  cooldownWindowMinutes: number;
  maxFollowupsPerStage: number;
}

export interface AiopsLiveStepEvent {
  phase: string;
  actor: string;
  toolName?: string | null;
  durationMs?: number;
  message: string;
  timestamp: string;
}

export interface AiopsSentinelTickResult {
  passiveAnomaliesEnqueued: number;
  timersPromoted: number;
  inboxOutcome: AiopsSentinelInboxOutcome;
  outboxFlushed: number;
  incidentId?: string | null;
  serviceName?: string | null;
  specialistsConsulted?: string[];
  opikTraceId?: string | null;
  opikTraceUrl?: string | null;
  durationMs?: number;
}

export interface AiopsSimulateAlertResponse {
  accepted: boolean;
  outcome: 'ENQUEUED' | 'DUPLICATE_IGNORED' | 'COOLDOWN_SKIPPED';
  eventId?: string;
}

export interface AiopsSentinelLedgerResponse {
  inboxEvents: AiopsInboxLedgerItem[];
  timers: AiopsTimerLedgerItem[];
  outboxMessages: AiopsOutboxLedgerItem[];
  shieldInterceptions: AiopsShieldInterceptionItem[];
}
