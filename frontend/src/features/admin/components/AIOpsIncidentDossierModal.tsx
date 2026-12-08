import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Chip from '@mui/material/Chip';
import CircularProgress from '@mui/material/CircularProgress';
import Divider from '@mui/material/Divider';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
import { alpha } from '@mui/material/styles';
import {
  Clock,
  ExternalLink,
  FileText,
  Inbox,
  MessageSquare,
  ShieldCheck,
} from 'lucide-react';
import { ChatMarkdownRenderer } from '../../../components/chat/ChatMarkdownRenderer';
import { StandardModal } from '../../../components/common/StandardModal';
import { useAiopsIncidentDetails } from '../hooks/useAIOps';

export interface AIOpsIncidentDossierModalProps {
  incidentId: string | null;
  onClose: () => void;
  onOpenChatForIncident: (incidentId: string, serviceName: string) => void;
}

const SPECIALIST_LABELS: Record<string, string> = {
  consult_k8s_specialist: '☸️ Kubernetes & Containers',
  consult_postgres_specialist: '🐘 PostgreSQL 16 & PgBouncer',
  consult_prometheus_specialist: '📈 Prometheus Metrics',
  consult_loki_specialist: '📜 Loki Logs',
  consult_glitchtip_specialist: '🐛 GlitchTip Exceptions',
  consult_opik_specialist: '🧠 Opik LLMOps',
  read_operational_skill: '📚 Playbook Operacional',
};

export const AIOpsIncidentDossierModal = ({
  incidentId,
  onClose,
  onOpenChatForIncident,
}: AIOpsIncidentDossierModalProps) => {
  const { data: incident, isLoading } = useAiopsIncidentDetails(incidentId);

  const latestRca = incident?.rcaReports?.[0];
  const inboxEvents = incident?.inboxEvents ?? [];
  const timers = incident?.timers ?? [];
  const actionAudits = incident?.actionAudits ?? [];
  const specialists = incident?.specialistsConsulted ?? [];

  return (
    <StandardModal
      open={Boolean(incidentId)}
      onClose={onClose}
      size="lg"
      icon={<FileText size={22} />}
      title={
        incident
          ? `Dossiê do Incidente — ${incident.serviceName}`
          : 'Carregando Dossiê do Incidente...'
      }
      subtitle={
        incident
          ? `ID: ${incident.id} • Detectado em ${new Date(incident.detectedAt).toLocaleString('pt-BR')} • Versão OCC v${incident.version ?? 1} (Epoch g${incident.stageGeneration ?? 1})`
          : undefined
      }
      showConfirm={Boolean(incident)}
      confirmText="Investigar no Chat SRE"
      confirmIcon={<MessageSquare size={16} />}
      onConfirm={() => {
        if (incident) {
          onOpenChatForIncident(incident.id, incident.serviceName);
          onClose();
        }
      }}
      cancelText="Fechar"
      extraFooterActions={
        incident?.opikTraceUrl ? (
          <Button
            variant="outlined"
            color="secondary"
            size="small"
            component="a"
            href={incident.opikTraceUrl}
            target="_blank"
            rel="noopener noreferrer"
            endIcon={<ExternalLink size={14} />}
            sx={{ textTransform: 'none', fontWeight: 700 }}
          >
            Abrir Árvore de Spans no Opik
          </Button>
        ) : undefined
      }
    >
      {isLoading || !incident ? (
        <Box sx={{ display: 'flex', justifyContent: 'center', py: 6 }}>
          <CircularProgress />
        </Box>
      ) : (
        <Stack spacing={2.5} sx={{ overflowY: 'auto', pr: 1 }}>
          {/* Cabeçalho de Status e Especialistas */}
          <Stack direction="row" spacing={1} sx={{ alignItems: 'center', flexWrap: 'wrap', gap: 1 }}>
            <Chip
              size="small"
              label={`Severidade: ${incident.severity}`}
              color={
                incident.severity === 'CRITICAL' || incident.severity === 'HIGH'
                  ? 'error'
                  : 'warning'
              }
            />
            <Chip
              size="small"
              label={`Status: ${incident.status}`}
              color={incident.status === 'RESOLVED' ? 'success' : 'info'}
            />
            <Chip size="small" variant="outlined" label={`Fonte: ${incident.triggerSource}`} />
            {latestRca && (
              <Chip
                size="small"
                color="primary"
                variant="outlined"
                label={`Classificação RCA: ${latestRca.classification}`}
              />
            )}
          </Stack>

          <Alert severity="warning">
            <strong>Gatilho Original:</strong> {incident.triggerMessage}
          </Alert>

          {specialists.length > 0 && (
            <Box>
              <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 700 }}>
                ESPECIALISTAS CONVOCADOS EM QUARENTENA DE CONTEXTO:
              </Typography>
              <Stack direction="row" spacing={1} sx={{ mt: 0.75, flexWrap: 'wrap', gap: 0.75 }}>
                {specialists.map((spec) => (
                  <Chip
                    key={spec}
                    size="small"
                    color="secondary"
                    label={SPECIALIST_LABELS[spec] ?? spec}
                  />
                ))}
              </Stack>
            </Box>
          )}

          <Divider />

          {/* Laudo Completo em Markdown */}
          <Box>
            <Typography variant="subtitle1" sx={{ fontWeight: 700, mb: 1 }}>
              Laudo de Análise de Causa-Raiz (RCA)
            </Typography>
            {latestRca ? (
              <Box
                sx={{
                  p: 2,
                  borderRadius: 1.5,
                  border: 1,
                  borderColor: 'divider',
                  bgcolor: (theme) => alpha(theme.palette.primary.main, 0.03),
                }}
              >
                <ChatMarkdownRenderer content={latestRca.fullMarkdownReport} />
              </Box>
            ) : (
              <Typography variant="body2" color="text.secondary">
                Nenhum laudo de RCA gerado ainda para este incidente.
              </Typography>
            )}
          </Box>

          <Divider />

          {/* Linha do Tempo das Gavetas ACID (Inbox, Timers e Auditoria HITL) */}
          <Box>
            <Typography variant="subtitle1" sx={{ fontWeight: 700, mb: 1.5 }}>
              Linha do Tempo Auditável (Gavetas ACID & Human-in-the-Loop)
            </Typography>
            <Stack spacing={1}>
              {inboxEvents.map((ev) => (
                <Box
                  key={ev.id}
                  sx={{
                    p: 1.25,
                    borderRadius: 1.5,
                    border: 1,
                    borderColor: 'divider',
                  }}
                >
                  <Stack
                    direction="row"
                    spacing={1}
                    sx={{ alignItems: 'center', justifyContent: 'space-between' }}
                  >
                    <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
                      <Inbox size={15} />
                      <Typography variant="body2" sx={{ fontWeight: 700 }}>
                        Event Inbox ({ev.eventType})
                      </Typography>
                      <Chip size="small" label={ev.status} variant="outlined" />
                    </Stack>
                    <Typography variant="caption" color="text.secondary">
                      {new Date(ev.createdAt).toLocaleString('pt-BR')}
                    </Typography>
                  </Stack>
                  <Typography variant="caption" color="text.secondary">
                    Chave idempotente: <code>{ev.idempotencyKey}</code> • {ev.payloadSummary}
                  </Typography>
                </Box>
              ))}

              {timers.map((timer) => (
                <Box
                  key={timer.id}
                  sx={{
                    p: 1.25,
                    borderRadius: 1.5,
                    border: 1,
                    borderColor: 'divider',
                  }}
                >
                  <Stack
                    direction="row"
                    spacing={1}
                    sx={{ alignItems: 'center', justifyContent: 'space-between' }}
                  >
                    <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
                      <Clock size={15} />
                      <Typography variant="body2" sx={{ fontWeight: 700 }}>
                        Timer Durável (Epoch g{timer.expectedGeneration})
                      </Typography>
                      <Chip
                        size="small"
                        color={timer.status === 'FIRED' ? 'success' : 'info'}
                        label={timer.status}
                      />
                    </Stack>
                    <Typography variant="caption" color="text.secondary">
                      Disparo previsto: {new Date(timer.fireAt).toLocaleString('pt-BR')}
                    </Typography>
                  </Stack>
                  <Typography variant="caption" color="text.secondary">
                    {timer.reason}
                  </Typography>
                </Box>
              ))}

              {actionAudits.map((audit) => (
                <Box
                  key={audit.id}
                  sx={{
                    p: 1.25,
                    borderRadius: 1.5,
                    border: 1,
                    borderColor: 'divider',
                  }}
                >
                  <Stack
                    direction="row"
                    spacing={1}
                    sx={{ alignItems: 'center', justifyContent: 'space-between' }}
                  >
                    <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
                      <ShieldCheck size={15} />
                      <Typography variant="body2" sx={{ fontWeight: 700 }}>
                        Ação Humana ({audit.actionType})
                      </Typography>
                      <Chip size="small" color="success" label={audit.executionStatus} />
                    </Stack>
                    <Typography variant="caption" color="text.secondary">
                      {new Date(audit.executedAt).toLocaleString('pt-BR')}
                    </Typography>
                  </Stack>
                  <Typography variant="caption" color="text.secondary">
                    Aprovada por {audit.executedByEmail} em <code>{audit.targetResource}</code>
                  </Typography>
                </Box>
              ))}

              {inboxEvents.length === 0 && timers.length === 0 && actionAudits.length === 0 && (
                <Typography variant="body2" color="text.secondary">
                  Nenhum evento complementar registrado nas gavetas para este incidente.
                </Typography>
              )}
            </Stack>
          </Box>
        </Stack>
      )}
    </StandardModal>
  );
};
