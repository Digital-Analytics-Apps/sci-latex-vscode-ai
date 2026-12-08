import Box from '@mui/material/Box';
import Chip from '@mui/material/Chip';
import Stack from '@mui/material/Stack';
import Tab from '@mui/material/Tab';
import Tabs from '@mui/material/Tabs';
import type { GridColDef } from '@mui/x-data-grid';
import {
  Clock,
  ExternalLink,
  FileText,
  Inbox,
  MessageSquare,
  Send,
  ShieldAlert,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import { AutoSizer } from 'react-virtualized-auto-sizer';
import { GenericDataGrid } from '../../../components/common/GenericDataGrid';
import { TableHeaderFilterToolbar } from '../../../components/common/TableFilters';
import {
  createActionsColumn,
  createChipColumn,
  createDateColumn,
  createTitleSubtitleColumn,
} from '../../../components/common/dataGridColumns';
import { useTableFilters } from '../../../hooks/useTableFilters';
import { AIOpsAlwaysOnCard } from '../components/AIOpsAlwaysOnCard';
import { AIOpsIncidentDossierModal } from '../components/AIOpsIncidentDossierModal';
import { useAiopsIncidents, useAiopsSentinelLedger } from '../hooks/useAIOps';
import {
  AiopsInboxLedgerItem,
  AiopsIncidentItem,
  AiopsOutboxLedgerItem,
  AiopsShieldInterceptionItem,
  AiopsTimerLedgerItem,
  IncidentSeverity,
  IncidentStatus,
} from '../types/aiops.types';

export interface AIOpsSentinelTabProps {
  autoRefresh: boolean;
  onOpenCopilot: () => void;
  onOpenIncidentChat: (incidentId: string, serviceName: string) => void;
}

export interface AiopsIncidentTableFilters {
  search: string;
  severity: string;
  status: string;
  triggerSource: string;
}

const DEFAULT_FILTERS: AiopsIncidentTableFilters = {
  search: '',
  severity: '',
  status: '',
  triggerSource: '',
};

const SEVERITY_OPTIONS = [
  { value: '', label: 'Todas as Severidades' },
  { value: 'CRITICAL', label: 'Crítica (CRITICAL)' },
  { value: 'HIGH', label: 'Alta (HIGH)' },
  { value: 'MEDIUM', label: 'Média (MEDIUM)' },
  { value: 'LOW', label: 'Baixa (LOW)' },
];

const STATUS_OPTIONS = [
  { value: '', label: 'Todos os Status' },
  { value: 'OPEN', label: 'Aberto (OPEN)' },
  { value: 'INVESTIGATING', label: 'Investigando (INVESTIGATING)' },
  { value: 'MITIGATED', label: 'Mitigado (MITIGATED)' },
  { value: 'RESOLVED', label: 'Resolvido (RESOLVED)' },
];

const SOURCE_OPTIONS = [
  { value: '', label: 'Todas as Fontes' },
  { value: 'PROMETHEUS_ALERT', label: 'Prometheus Alert' },
  { value: 'GLITCHTIP_ISSUE', label: 'GlitchTip Exception' },
  { value: 'LOKI_ERROR', label: 'Loki Error Log' },
  { value: 'PASSIVE_SENTINEL', label: 'Porteiro Passivo' },
];

const SPECIALIST_SHORT_NAMES: Record<string, string> = {
  consult_k8s_specialist: '☸️ K8s',
  consult_postgres_specialist: '🐘 Postgres',
  consult_prometheus_specialist: '📈 Prometheus',
  consult_loki_specialist: '📜 Loki',
  consult_glitchtip_specialist: '🐛 GlitchTip',
  consult_opik_specialist: '🧠 Opik',
  read_operational_skill: '📚 Playbook',
};

type AcidDrawerView = 'INBOX' | 'SHIELDS' | 'TIMERS' | 'OUTBOX';

export const AIOpsSentinelTab = ({
  autoRefresh,
  onOpenCopilot,
  onOpenIncidentChat,
}: AIOpsSentinelTabProps) => {
  const [historySubTab, setHistorySubTab] = useState<'INCIDENTS' | 'LEDGER'>('INCIDENTS');
  const [drawerView, setDrawerView] = useState<AcidDrawerView>('INBOX');
  const [selectedIncidentId, setSelectedIncidentId] = useState<string | null>(null);

  const { filters, isFiltered, resetFilters, searchProps, bindSelect } =
    useTableFilters<AiopsIncidentTableFilters>(DEFAULT_FILTERS);

  const queryFilters = useMemo(
    () => ({
      search: filters.search || undefined,
      severity: (filters.severity || undefined) as IncidentSeverity | undefined,
      status: (filters.status || undefined) as IncidentStatus | undefined,
      triggerSource: filters.triggerSource || undefined,
      limit: 50,
      page: 1,
    }),
    [filters.search, filters.severity, filters.status, filters.triggerSource]
  );

  const { data: incidentsData, isLoading: isLoadingIncidents } = useAiopsIncidents(
    queryFilters,
    autoRefresh
  );
  const { data: ledgerData, isLoading: isLoadingLedger } = useAiopsSentinelLedger(50, autoRefresh);

  const incidents = incidentsData?.incidents ?? [];
  const inboxEvents = ledgerData?.inboxEvents ?? [];
  const shieldInterceptions = ledgerData?.shieldInterceptions ?? [];
  const timers = ledgerData?.timers ?? [];
  const outboxMessages = ledgerData?.outboxMessages ?? [];

  const incidentColumns = useMemo<GridColDef<AiopsIncidentItem>[]>(
    () => [
      createTitleSubtitleColumn<AiopsIncidentItem>(
        {
          field: 'serviceName',
          headerName: 'Serviço & Sintoma Detectado',
          flex: 1.8,
          minWidth: 260,
        },
        (params) => ({
          title: `${params.row.serviceName} (${params.row.namespace})`,
          subtitle: params.row.triggerMessage,
        })
      ),
      createChipColumn<AiopsIncidentItem>(
        {
          field: 'severity',
          headerName: 'Severidade',
          width: 125,
        },
        (params) => ({
          label: params.row.severity,
          color:
            params.row.severity === 'CRITICAL' || params.row.severity === 'HIGH'
              ? 'error'
              : params.row.severity === 'MEDIUM'
                ? 'warning'
                : 'info',
        })
      ),
      createChipColumn<AiopsIncidentItem>(
        {
          field: 'status',
          headerName: 'Status',
          width: 145,
        },
        (params) => ({
          label: params.row.status,
          color:
            params.row.status === 'RESOLVED'
              ? 'success'
              : params.row.status === 'MITIGATED'
                ? 'info'
                : 'warning',
          variant: 'outlined',
        })
      ),
      createChipColumn<AiopsIncidentItem>(
        {
          field: 'latestClassification',
          headerName: 'Causa-Raiz',
          width: 145,
        },
        (params) => ({
          label: params.row.latestClassification ?? 'EM TRIAGEM',
          color:
            params.row.latestClassification === 'INFRASTRUCTURE'
              ? 'secondary'
              : params.row.latestClassification === 'HYBRID'
                ? 'warning'
                : 'primary',
          variant: 'outlined',
        })
      ),
      createTitleSubtitleColumn<AiopsIncidentItem>(
        {
          field: 'specialistsConsulted',
          headerName: 'Time Acionado',
          flex: 1,
          minWidth: 165,
        },
        (params) => {
          const list = params.row.specialistsConsulted ?? [];
          return {
            title:
              list.length > 0
                ? list.map((s) => SPECIALIST_SHORT_NAMES[s] ?? s).join(', ')
                : 'Triagem Direta',
            subtitle: `OCC v${params.row.version ?? 1} • Epoch g${params.row.stageGeneration ?? 1}`,
          };
        }
      ),
      createDateColumn<AiopsIncidentItem>({
        field: 'detectedAt',
        headerName: 'Detectado em',
        width: 120,
      }),
      createActionsColumn<AiopsIncidentItem>(
        {
          field: 'actions',
          headerName: 'Auditoria & Replay',
          width: 280,
        },
        [
          {
            label: 'Dossiê',
            variant: 'outlined',
            color: 'primary',
            icon: <FileText size={14} />,
            onClick: (row) => setSelectedIncidentId(row.id),
          },
          {
            label: 'Chat',
            variant: 'contained',
            color: 'primary',
            icon: <MessageSquare size={14} />,
            onClick: (row) => onOpenIncidentChat(row.id, row.serviceName),
          },
          {
            label: 'Opik',
            variant: 'outlined',
            color: 'secondary',
            icon: <ExternalLink size={14} />,
            show: (row) => Boolean(row.opikTraceUrl),
            onClick: (row) => {
              if (row.opikTraceUrl) {
                window.open(row.opikTraceUrl, '_blank', 'noopener,noreferrer');
              }
            },
          },
        ]
      ),
    ],
    [onOpenIncidentChat]
  );

  const inboxColumns = useMemo<GridColDef<AiopsInboxLedgerItem>[]>(
    () => [
      createTitleSubtitleColumn<AiopsInboxLedgerItem>(
        {
          field: 'idempotencyKey',
          headerName: 'Chave Idempotente & Resumo',
          flex: 1.8,
          minWidth: 280,
        },
        (params) => ({
          title: params.row.idempotencyKey,
          subtitle: params.row.payloadSummary,
        })
      ),
      createChipColumn<AiopsInboxLedgerItem>(
        {
          field: 'eventType',
          headerName: 'Tipo',
          width: 185,
        },
        (params) => ({
          label: params.row.eventType,
          color: params.row.eventType === 'ALERT_TRIGGERED' ? 'primary' : 'info',
          variant: 'outlined',
        })
      ),
      createChipColumn<AiopsInboxLedgerItem>(
        {
          field: 'status',
          headerName: 'Status ACID',
          width: 150,
        },
        (params) => ({
          label: params.row.status,
          color:
            params.row.status === 'PROCESSED'
              ? 'success'
              : params.row.status === 'PROCESSING'
                ? 'warning'
                : params.row.status === 'SKIPPED_STALE'
                  ? 'default'
                  : 'info',
        })
      ),
      createTitleSubtitleColumn<AiopsInboxLedgerItem>(
        {
          field: 'entityKey',
          headerName: 'Entidade & Lease',
          flex: 1,
          minWidth: 180,
        },
        (params) => ({
          title: params.row.entityKey,
          subtitle: `Tentativas: ${params.row.attempts} • Worker: ${params.row.lockedBy ?? '—'}`,
        })
      ),
      createDateColumn<AiopsInboxLedgerItem>({
        field: 'createdAt',
        headerName: 'Recebido em',
        width: 130,
      }),
    ],
    []
  );

  const shieldColumns = useMemo<GridColDef<AiopsShieldInterceptionItem>[]>(
    () => [
      createChipColumn<AiopsShieldInterceptionItem>(
        {
          field: 'shieldType',
          headerName: 'Escudo Ativado',
          width: 220,
        },
        (params) => ({
          label:
            params.row.shieldType === 'IDEMPOTENCY_DUPLICATE'
              ? 'Idempotência (Duplicado)'
              : params.row.shieldType === 'ALERT_STORM_COOLDOWN'
                ? 'Cooldown Anti-Tempestade'
                : 'Epoch Gate (Timer Obsoleto)',
          color: params.row.shieldType === 'IDEMPOTENCY_DUPLICATE' ? 'info' : 'warning',
        })
      ),
      createTitleSubtitleColumn<AiopsShieldInterceptionItem>(
        {
          field: 'serviceName',
          headerName: 'Serviço & Chave Interceptada',
          flex: 1.5,
          minWidth: 260,
        },
        (params) => ({
          title: params.row.serviceName,
          subtitle: `Key: ${params.row.idempotencyKey} — ${params.row.reason}`,
        })
      ),
      createDateColumn<AiopsShieldInterceptionItem>({
        field: 'interceptedAt',
        headerName: 'Data',
        width: 130,
      }),
    ],
    []
  );

  const timerColumns = useMemo<GridColDef<AiopsTimerLedgerItem>[]>(
    () => [
      createTitleSubtitleColumn<AiopsTimerLedgerItem>(
        {
          field: 'reason',
          headerName: 'Serviço & Razão do Timer',
          flex: 1.6,
          minWidth: 260,
        },
        (params) => ({
          title: params.row.serviceName ?? params.row.incidentId,
          subtitle: params.row.reason,
        })
      ),
      createChipColumn<AiopsTimerLedgerItem>(
        {
          field: 'status',
          headerName: 'Status',
          width: 140,
        },
        (params) => ({
          label: `${params.row.status} (g${params.row.expectedGeneration})`,
          color: params.row.status === 'FIRED' ? 'success' : 'info',
        })
      ),
      createDateColumn<AiopsTimerLedgerItem>({
        field: 'fireAt',
        headerName: 'Disparo em',
        width: 135,
      }),
    ],
    []
  );

  const outboxColumns = useMemo<GridColDef<AiopsOutboxLedgerItem>[]>(
    () => [
      createTitleSubtitleColumn<AiopsOutboxLedgerItem>(
        {
          field: 'idempotencyKey',
          headerName: 'Mensagem Outbox & Canal',
          flex: 1.6,
          minWidth: 260,
        },
        (params) => ({
          title: params.row.idempotencyKey,
          subtitle: `Canal: ${params.row.channel} • Incidente: ${params.row.incidentId.slice(0, 8)}`,
        })
      ),
      createChipColumn<AiopsOutboxLedgerItem>(
        {
          field: 'status',
          headerName: 'Entrega',
          width: 130,
        },
        (params) => ({
          label: params.row.status,
          color: params.row.status === 'SENT' ? 'success' : 'warning',
        })
      ),
      createDateColumn<AiopsOutboxLedgerItem>({
        field: 'createdAt',
        headerName: 'Criado em',
        width: 135,
      }),
    ],
    []
  );

  return (
    <Stack spacing={2.5} sx={{ pb: 3 }}>
      {/* Card Superior: Sentinela Always-On + Console Ao Vivo SSE + Simulador */}
      <AIOpsAlwaysOnCard
        autoRefresh={autoRefresh}
        onOpenCopilot={onOpenCopilot}
        onOpenIncidentDossier={(id) => setSelectedIncidentId(id)}
      />

      {/* Navegação Secundária: Histórico de Incidentes vs Log Bruto das Gavetas ACID */}
      <Box sx={{ borderBottom: 1, borderColor: 'divider' }}>
        <Tabs
          value={historySubTab}
          onChange={(_, val: 'INCIDENTS' | 'LEDGER') => setHistorySubTab(val)}
          sx={{ minHeight: 42 }}
        >
          <Tab
            value="INCIDENTS"
            label={`Histórico de Incidentes & Laudos RCA (${incidentsData?.total ?? incidents.length})`}
            sx={{ textTransform: 'none', fontWeight: 700 }}
          />
          <Tab
            value="LEDGER"
            label={`Log Bruto das Gavetas ACID & Escudos (${inboxEvents.length + shieldInterceptions.length})`}
            sx={{ textTransform: 'none', fontWeight: 700 }}
          />
        </Tabs>
      </Box>

      {historySubTab === 'INCIDENTS' ? (
        <Box sx={{ height: 520, width: '100%' }}>
          <AutoSizer
            renderProp={({ height = 520, width }) => (
              <GenericDataGrid<AiopsIncidentItem>
                rows={incidents}
                columns={incidentColumns}
                getRowId={(row) => row.id}
                loading={isLoadingIncidents}
                height={height}
                width={width}
                rowHeight={68}
                pageSizeOptions={[5, 10, 25, 50]}
                emptyMessage="Nenhum incidente registrado para os filtros selecionados. Use 'Simular na Inbox' + 'Executar Ciclo Agora (Tick)' acima para testar!"
                headerToolbarContent={
                  <TableHeaderFilterToolbar<AiopsIncidentTableFilters>
                    search={{
                      placeholder: 'Buscar por serviço ou mensagem do gatilho...',
                      ...searchProps,
                    }}
                    selectFilters={[
                      {
                        id: 'severity',
                        label: 'Severidade',
                        options: SEVERITY_OPTIONS,
                        ...bindSelect('severity'),
                      },
                      {
                        id: 'status',
                        label: 'Status',
                        options: STATUS_OPTIONS,
                        ...bindSelect('status'),
                      },
                      {
                        id: 'triggerSource',
                        label: 'Fonte',
                        options: SOURCE_OPTIONS,
                        ...bindSelect('triggerSource'),
                      },
                    ]}
                    clearFilters={{
                      visible: isFiltered,
                      onClear: resetFilters,
                    }}
                  />
                }
              />
            )}
          />
        </Box>
      ) : (
        <Stack spacing={1.5}>
          <Stack direction="row" spacing={1} sx={{ flexWrap: 'wrap', gap: 1 }}>
            <Chip
              icon={<Inbox size={14} />}
              label={`1. Event Inbox (${inboxEvents.length})`}
              color={drawerView === 'INBOX' ? 'primary' : 'default'}
              onClick={() => setDrawerView('INBOX')}
              sx={{ fontWeight: 700 }}
            />
            <Chip
              icon={<ShieldAlert size={14} />}
              label={`2. Escudos Interceptados (${shieldInterceptions.length})`}
              color={drawerView === 'SHIELDS' ? 'warning' : 'default'}
              onClick={() => setDrawerView('SHIELDS')}
              sx={{ fontWeight: 700 }}
            />
            <Chip
              icon={<Clock size={14} />}
              label={`3. Timers Duráveis (${timers.length})`}
              color={drawerView === 'TIMERS' ? 'info' : 'default'}
              onClick={() => setDrawerView('TIMERS')}
              sx={{ fontWeight: 700 }}
            />
            <Chip
              icon={<Send size={14} />}
              label={`4. Outbox Transacional (${outboxMessages.length})`}
              color={drawerView === 'OUTBOX' ? 'success' : 'default'}
              onClick={() => setDrawerView('OUTBOX')}
              sx={{ fontWeight: 700 }}
            />
          </Stack>

          <Box sx={{ height: 440, width: '100%' }}>
            <AutoSizer
              renderProp={({ height = 440, width }) => {
                if (drawerView === 'SHIELDS') {
                  return (
                    <GenericDataGrid<AiopsShieldInterceptionItem>
                      title="Eventos Bloqueados pelos Escudos (Zero Tokens Consumidos)"
                      rows={shieldInterceptions}
                      columns={shieldColumns}
                      getRowId={(row) => row.id}
                      loading={isLoadingLedger}
                      height={height}
                      width={width}
                      rowHeight={64}
                      emptyMessage="Nenhum alerta duplicado ou bloqueado por cooldown nesta sessão. Clique duas vezes em 'Testar Escudo Duplicado' acima para ver o escudo atuar!"
                    />
                  );
                }
                if (drawerView === 'TIMERS') {
                  return (
                    <GenericDataGrid<AiopsTimerLedgerItem>
                      title="Relógio Durável (Validações Pós-Mitigação & Follow-ups)"
                      rows={timers}
                      columns={timerColumns}
                      getRowId={(row) => row.id}
                      loading={isLoadingLedger}
                      height={height}
                      width={width}
                      rowHeight={64}
                      emptyMessage="Nenhum timer durável registrado até o momento."
                    />
                  );
                }
                if (drawerView === 'OUTBOX') {
                  return (
                    <GenericDataGrid<AiopsOutboxLedgerItem>
                      title="Transactional Outbox (Despachos Idempotentes para SSE)"
                      rows={outboxMessages}
                      columns={outboxColumns}
                      getRowId={(row) => row.id}
                      loading={isLoadingLedger}
                      height={height}
                      width={width}
                      rowHeight={64}
                      emptyMessage="Nenhuma mensagem Outbox registrada até o momento."
                    />
                  );
                }
                return (
                  <GenericDataGrid<AiopsInboxLedgerItem>
                    title="Event Inbox Transacional (Todos os Eventos Recebidos)"
                    rows={inboxEvents}
                    columns={inboxColumns}
                    getRowId={(row) => row.id}
                    loading={isLoadingLedger}
                    height={height}
                    width={width}
                    rowHeight={64}
                    emptyMessage="Nenhum evento registrado na Event Inbox."
                  />
                );
              }}
            />
          </Box>
        </Stack>
      )}

      {/* Modal de Dossiê Completo & Linha do Tempo do Incidente */}
      <AIOpsIncidentDossierModal
        incidentId={selectedIncidentId}
        onClose={() => setSelectedIncidentId(null)}
        onOpenChatForIncident={onOpenIncidentChat}
      />
    </Stack>
  );
};
