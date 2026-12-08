import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import Chip from '@mui/material/Chip';
import CircularProgress from '@mui/material/CircularProgress';
import Divider from '@mui/material/Divider';
import Grid from '@mui/material/Grid';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
import { alpha } from '@mui/material/styles';
import {
  Activity,
  ArrowRight,
  Bot,
  Clock,
  Database,
  ExternalLink,
  FileText,
  FlaskConical,
  Inbox,
  Play,
  Send,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Terminal,
  Wrench,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import {
  useAiopsSentinelStatus,
  useAiopsSentinelTickMutation,
  useAiopsSimulateAlertMutation,
} from '../hooks/useAIOps';
import {
  AiopsLiveStepEvent,
  AiopsSentinelInboxOutcome,
  AiopsSimulatePreset,
} from '../types/aiops.types';

export interface AIOpsAlwaysOnCardProps {
  autoRefresh?: boolean;
  compact?: boolean;
  onOpenCopilot?: () => void;
  onOpenIncidentDossier?: (incidentId: string) => void;
  onNavigateToAiopsTab?: () => void;
}

const OUTCOME_LABELS: Record<AiopsSentinelInboxOutcome, string> = {
  EMPTY: 'Inbox vazia — vigília concluída com 0 tokens gastos.',
  INVESTIGATED: 'Alerta investigado proativamente pelo Time de Especialistas SRE!',
  AUTO_RESOLVED: 'Incidente validado pós-mitigação e resolvido automaticamente (RESOLVED)!',
  RECHECK_SCHEDULED: 'Serviço ainda em estabilização — novo timer de 10 min agendado.',
  GUARDRAIL_STOPPED: 'Limite do Guardrail atingido — escalado para revisão humana.',
  SKIPPED_STALE: 'Timer zumbi de geração anterior descartado pelo Wakeup Gate (0 tokens).',
};

const SPECIALIST_FRIENDLY_NAMES: Record<string, string> = {
  consult_k8s_specialist: '☸️ K8s',
  consult_postgres_specialist: '🐘 Postgres & PgBouncer',
  consult_prometheus_specialist: '📈 Prometheus',
  consult_loki_specialist: '📜 Loki Logs',
  consult_glitchtip_specialist: '🐛 GlitchTip',
  consult_opik_specialist: '🧠 Opik LLMOps',
  read_operational_skill: '📚 Playbook SRE',
};

const SIMULATE_OUTCOME_MESSAGES = {
  ENQUEUED: 'Alerta simulado enfileirado na Event Inbox! Clique em "Executar Ciclo Agora (Tick)" para assistir ao Time SRE ao vivo.',
  DUPLICATE_IGNORED:
    'Escudo de Idempotência ativado (DUPLICATE_IGNORED): a mesma chave já existe na Inbox, 0 tokens gastos!',
  COOLDOWN_SKIPPED:
    'Escudo Anti-Tempestade ativado (COOLDOWN_SKIPPED): serviço já possui incidente em investigação nos últimos 15 min!',
} as const;

export const AIOpsAlwaysOnCard = ({
  autoRefresh = true,
  compact = false,
  onOpenCopilot,
  onOpenIncidentDossier,
  onNavigateToAiopsTab,
}: AIOpsAlwaysOnCardProps) => {
  const { data: status } = useAiopsSentinelStatus(autoRefresh);
  const tickMutation = useAiopsSentinelTickMutation();
  const simulateMutation = useAiopsSimulateAlertMutation();

  const [liveSteps, setLiveSteps] = useState<AiopsLiveStepEvent[]>([]);
  const [elapsedSeconds, setElapsedSeconds] = useState<number>(0);

  useEffect(() => {
    if (!tickMutation.isPending) {
      return;
    }
    const started = Date.now();
    const interval = setInterval(() => {
      setElapsedSeconds(Number(((Date.now() - started) / 1000).toFixed(1)));
    }, 200);
    return () => clearInterval(interval);
  }, [tickMutation.isPending]);

  const pendingInbox = status?.pendingInbox ?? 0;
  const processingInbox = status?.processingInbox ?? 0;
  const scheduledTimers = status?.scheduledTimers ?? 0;
  const pendingOutbox = status?.pendingOutbox ?? 0;
  const cooldownMinutes = status?.cooldownWindowMinutes ?? 15;
  const maxFollowups = status?.maxFollowupsPerStage ?? 2;

  const isRunning = tickMutation.isPending || processingInbox > 0;

  const handleRunTick = () => {
    setLiveSteps([]);
    setElapsedSeconds(0);
    tickMutation.mutate((step) => {
      setLiveSteps((prev) => [...prev, step]);
    });
  };

  const handleSimulate = (preset: AiopsSimulatePreset) => {
    simulateMutation.mutate(preset);
  };

  if (compact) {
    return (
      <Card
        variant="outlined"
        sx={{
          borderRadius: 2,
          borderColor: 'divider',
          bgcolor: 'background.paper',
        }}
      >
        <CardContent sx={{ p: 2 }}>
          <Stack
            direction={{ xs: 'column', md: 'row' }}
            spacing={2}
            sx={{ alignItems: { xs: 'flex-start', md: 'center' }, justifyContent: 'space-between' }}
          >
            <Stack direction="row" spacing={1.5} sx={{ alignItems: 'center' }}>
              <Box
                sx={{
                  display: 'flex',
                  p: 1,
                  borderRadius: 1.5,
                  color: 'primary.main',
                  bgcolor: (theme) => alpha(theme.palette.primary.main, 0.1),
                }}
              >
                <Activity size={18} />
              </Box>
              <Box>
                <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>
                  Sentinela AIOps Always-On (ADR-020)
                </Typography>
                <Typography variant="caption" color="text.secondary">
                  Inbox: <strong>{pendingInbox}</strong> pendentes • Timers:{' '}
                  <strong>{scheduledTimers}</strong> • Outbox: <strong>{pendingOutbox}</strong> •
                  Ollama qwen3.5 local + Opik Tracing ativo
                </Typography>
              </Box>
            </Stack>

            <Stack direction="row" spacing={1}>
              <Chip
                label={isRunning ? 'Investigando Agora' : 'Vigília Ativa (0 Tokens)'}
                color={isRunning ? 'warning' : 'success'}
                size="small"
              />
              {onNavigateToAiopsTab && (
                <Button
                  variant="contained"
                  size="small"
                  endIcon={<ArrowRight size={14} />}
                  onClick={onNavigateToAiopsTab}
                  sx={{ textTransform: 'none', fontWeight: 700 }}
                >
                  Abrir Central AIOps & Histórico
                </Button>
              )}
            </Stack>
          </Stack>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card
      variant="outlined"
      sx={{
        borderRadius: 2,
        borderColor: 'divider',
        bgcolor: 'background.paper',
      }}
    >
      <CardContent sx={{ p: 2.5 }}>
        <Stack
          direction={{ xs: 'column', md: 'row' }}
          spacing={2}
          sx={{
            alignItems: { xs: 'flex-start', md: 'center' },
            justifyContent: 'space-between',
            mb: 2.5,
          }}
        >
          <Stack direction="row" spacing={1.5} sx={{ alignItems: 'center' }}>
            <Box
              sx={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                p: 1,
                borderRadius: 1.5,
                color: 'primary.main',
                bgcolor: (theme) => alpha(theme.palette.primary.main, 0.1),
              }}
            >
              <Activity size={20} />
            </Box>
            <Box>
              <Typography variant="h6" sx={{ fontWeight: 700 }}>
                Sentinela AIOps Always-On & Time de Especialistas (ADR-020)
              </Typography>
              <Typography variant="body2" color="text.secondary">
                Monitoramento orientado a eventos em 4 gavetas ACID • LLM Local (Ollama qwen3.5:4b)
                • Tracing hierárquico no Opik (`scia-aiops-sentinel`)
              </Typography>
            </Box>
          </Stack>

          <Stack direction="row" spacing={1} sx={{ alignItems: 'center', flexWrap: 'wrap' }}>
            <Chip
              label={isRunning ? `Executando (${elapsedSeconds}s)` : 'Vigília Ativa (0 Tokens)'}
              color={isRunning ? 'warning' : 'success'}
              size="small"
            />
            <Chip
              icon={<ShieldCheck size={14} />}
              label={`Cooldown ${cooldownMinutes}m • Máx ${maxFollowups} checks`}
              size="small"
              variant="outlined"
            />
            <Button
              variant="text"
              size="small"
              component="a"
              href="http://localhost:5174"
              target="_blank"
              rel="noopener noreferrer"
              endIcon={<ExternalLink size={13} />}
              sx={{ textTransform: 'none', fontWeight: 700 }}
            >
              Painel Opik
            </Button>
          </Stack>
        </Stack>

        <Grid container spacing={2} sx={{ mb: 2 }}>
          <Grid size={{ xs: 12, sm: 6, md: 3 }}>
            <Box
              sx={{
                p: 1.5,
                borderRadius: 1.5,
                border: 1,
                borderColor: pendingInbox > 0 ? 'warning.main' : 'divider',
                bgcolor: (theme) =>
                  alpha(
                    pendingInbox > 0 ? theme.palette.warning.main : theme.palette.primary.main,
                    0.06
                  ),
              }}
            >
              <Stack direction="row" spacing={1} sx={{ alignItems: 'center', mb: 0.5 }}>
                <Inbox size={16} />
                <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 600 }}>
                  1. Event Inbox
                </Typography>
              </Stack>
              <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>
                {pendingInbox} pendentes
              </Typography>
              <Typography variant="caption" color="text.secondary">
                {processingInbox} em processamento (Claim)
              </Typography>
            </Box>
          </Grid>

          <Grid size={{ xs: 12, sm: 6, md: 3 }}>
            <Box
              sx={{
                p: 1.5,
                borderRadius: 1.5,
                border: 1,
                borderColor: 'divider',
                bgcolor: (theme) => alpha(theme.palette.info.main, 0.04),
              }}
            >
              <Stack direction="row" spacing={1} sx={{ alignItems: 'center', mb: 0.5 }}>
                <Clock size={16} />
                <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 600 }}>
                  2. Timers Duráveis
                </Typography>
              </Stack>
              <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>
                {scheduledTimers} agendados
              </Typography>
              <Typography variant="caption" color="text.secondary">
                Validação de cura pós-mitigação (10m)
              </Typography>
            </Box>
          </Grid>

          <Grid size={{ xs: 12, sm: 6, md: 3 }}>
            <Box
              sx={{
                p: 1.5,
                borderRadius: 1.5,
                border: 1,
                borderColor: 'divider',
                bgcolor: (theme) => alpha(theme.palette.success.main, 0.04),
              }}
            >
              <Stack direction="row" spacing={1} sx={{ alignItems: 'center', mb: 0.5 }}>
                <Send size={16} />
                <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 600 }}>
                  3. Outbox Transacional
                </Typography>
              </Stack>
              <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>
                {pendingOutbox} na fila
              </Typography>
              <Typography variant="caption" color="text.secondary">
                Entrega idempotente via SSE
              </Typography>
            </Box>
          </Grid>

          <Grid size={{ xs: 12, sm: 6, md: 3 }}>
            <Box
              sx={{
                p: 1.5,
                borderRadius: 1.5,
                border: 1,
                borderColor: 'divider',
                bgcolor: (theme) => alpha(theme.palette.secondary.main, 0.04),
              }}
            >
              <Stack direction="row" spacing={1} sx={{ alignItems: 'center', mb: 0.5 }}>
                <ShieldCheck size={16} />
                <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 600 }}>
                  4. Time SRE & Escudos
                </Typography>
              </Stack>
              <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>
                6 Especialistas
              </Typography>
              <Typography variant="caption" color="text.secondary">
                OCC version + Epoch Guard ativos
              </Typography>
            </Box>
          </Grid>
        </Grid>

        {simulateMutation.data && (
          <Alert
            severity={simulateMutation.data.accepted ? 'success' : 'warning'}
            sx={{ mb: 2 }}
          >
            {SIMULATE_OUTCOME_MESSAGES[simulateMutation.data.outcome]}
          </Alert>
        )}

        {/* Console Ao Vivo de Telemetria de Agentes e Ferramentas (SSE) */}
        {(tickMutation.isPending || liveSteps.length > 0) && (
          <Box
            sx={{
              mb: 2,
              p: 2,
              borderRadius: 1.5,
              border: 1,
              borderColor: tickMutation.isPending ? 'primary.main' : 'divider',
              bgcolor: (theme) => alpha(theme.palette.text.primary, 0.03),
            }}
          >
            <Stack
              direction="row"
              spacing={1}
              sx={{ alignItems: 'center', justifyContent: 'space-between', mb: 1.5 }}
            >
              <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
                <Terminal size={16} />
                <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>
                  Telemetria em Tempo Real do Ciclo Always-On
                </Typography>
                {tickMutation.isPending && <CircularProgress size={14} />}
              </Stack>
              <Chip
                size="small"
                variant="outlined"
                label={
                  tickMutation.isPending
                    ? `Em andamento • ${elapsedSeconds}s`
                    : `Concluído (${((tickMutation.data?.durationMs ?? 0) / 1000).toFixed(1)}s)`
                }
              />
            </Stack>

            <Stack spacing={0.75} sx={{ maxHeight: 220, overflowY: 'auto' }}>
              {liveSteps.length === 0 && tickMutation.isPending && (
                <Typography variant="caption" color="text.secondary">
                  Iniciando conexão SSE com o motor Always-On e carregando qwen3.5:4b...
                </Typography>
              )}
              {liveSteps.map((step, index) => {
                const isSpecialist =
                  step.phase === 'SPECIALIST_DELEGATED' || step.phase === 'SPECIALIST_COMPLETED';
                const isTool =
                  step.phase === 'MCP_TOOL_CALL' || step.phase === 'MCP_TOOL_COMPLETED';
                return (
                  <Stack
                    key={`${step.timestamp}-${index}`}
                    direction="row"
                    spacing={1}
                    sx={{ alignItems: 'center', py: 0.25 }}
                  >
                    <Chip
                      size="small"
                      color={
                        isSpecialist
                          ? 'secondary'
                          : isTool
                            ? 'info'
                            : step.phase === 'ACID_COMMIT'
                              ? 'success'
                              : 'default'
                      }
                      icon={
                        isSpecialist ? (
                          <Bot size={12} />
                        ) : isTool ? (
                          <Wrench size={12} />
                        ) : undefined
                      }
                      label={step.actor}
                      sx={{ height: 22, fontSize: '0.7rem', fontWeight: 700 }}
                    />
                    <Typography variant="caption" color="text.primary" sx={{ flex: 1 }}>
                      {step.message}
                    </Typography>
                  </Stack>
                );
              })}
            </Stack>
          </Box>
        )}

        {tickMutation.data && (
          <Alert
            severity={tickMutation.data.inboxOutcome === 'INVESTIGATED' ? 'success' : 'info'}
            sx={{ mb: 2 }}
            action={
              <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
                {tickMutation.data.incidentId && onOpenIncidentDossier && (
                  <Button
                    color="inherit"
                    size="small"
                    startIcon={<FileText size={14} />}
                    onClick={() => {
                      if (tickMutation.data?.incidentId) {
                        onOpenIncidentDossier(tickMutation.data.incidentId);
                      }
                    }}
                    sx={{ textTransform: 'none', fontWeight: 700 }}
                  >
                    Ver Dossiê RCA
                  </Button>
                )}
                {tickMutation.data.opikTraceUrl && (
                  <Button
                    color="inherit"
                    size="small"
                    component="a"
                    href={tickMutation.data.opikTraceUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    endIcon={<ExternalLink size={14} />}
                    sx={{ textTransform: 'none', fontWeight: 700 }}
                  >
                    Ver Trace no Opik
                  </Button>
                )}
              </Stack>
            }
          >
            <Stack spacing={0.75}>
              <Typography variant="body2">
                <strong>Ciclo Executado:</strong> {OUTCOME_LABELS[tickMutation.data.inboxOutcome]} (
                {tickMutation.data.passiveAnomaliesEnqueued} anomalias passivas •{' '}
                {tickMutation.data.timersPromoted} timers despertados •{' '}
                {tickMutation.data.outboxFlushed} eventos Outbox enviados)
              </Typography>
              {tickMutation.data.specialistsConsulted &&
                tickMutation.data.specialistsConsulted.length > 0 && (
                  <Stack direction="row" spacing={0.75} sx={{ alignItems: 'center', flexWrap: 'wrap' }}>
                    <Typography variant="caption" sx={{ fontWeight: 700 }}>
                      Time consultado pelo Comandante:
                    </Typography>
                    {tickMutation.data.specialistsConsulted.map((spec) => (
                      <Chip
                        key={spec}
                        size="small"
                        color="secondary"
                        variant="outlined"
                        label={SPECIALIST_FRIENDLY_NAMES[spec] ?? spec}
                        sx={{ height: 20, fontSize: '0.7rem' }}
                      />
                    ))}
                  </Stack>
                )}
            </Stack>
          </Alert>
        )}

        <Divider sx={{ mb: 2 }} />

        <Stack
          direction={{ xs: 'column', lg: 'row' }}
          spacing={1.5}
          sx={{ justifyContent: 'space-between', alignItems: { xs: 'stretch', lg: 'center' } }}
        >
          {/* Barra rápida de simulação para testes sem precisar de curl */}
          <Stack direction="row" spacing={1} sx={{ alignItems: 'center', flexWrap: 'wrap' }}>
            <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 700, mr: 0.5 }}>
              <FlaskConical size={13} style={{ verticalAlign: 'middle', marginRight: 4 }} />
              Simular na Inbox:
            </Typography>
            <Button
              variant="outlined"
              color="secondary"
              size="small"
              startIcon={<Database size={13} />}
              disabled={simulateMutation.isPending || tickMutation.isPending}
              onClick={() => handleSimulate('POSTGRES_POOL')}
              sx={{ textTransform: 'none', fontSize: '0.76rem' }}
            >
              Alerta PostgreSQL
            </Button>
            <Button
              variant="outlined"
              color="warning"
              size="small"
              disabled={simulateMutation.isPending || tickMutation.isPending}
              onClick={() => handleSimulate('COMPILER_OOM')}
              sx={{ textTransform: 'none', fontSize: '0.76rem' }}
            >
              Pod OOMKilled
            </Button>
            <Button
              variant="outlined"
              color="info"
              size="small"
              startIcon={<ShieldAlert size={13} />}
              disabled={simulateMutation.isPending || tickMutation.isPending}
              onClick={() => handleSimulate('DUPLICATE_SHIELD_TEST')}
              sx={{ textTransform: 'none', fontSize: '0.76rem' }}
            >
              Testar Escudo Duplicado
            </Button>
          </Stack>

          <Stack direction="row" spacing={1.5} sx={{ justifyContent: 'flex-end' }}>
            <Button
              variant="outlined"
              size="small"
              startIcon={<Play size={14} />}
              disabled={tickMutation.isPending}
              onClick={handleRunTick}
              sx={{ textTransform: 'none', fontWeight: 700 }}
            >
              {tickMutation.isPending
                ? `Executando Ciclo (${elapsedSeconds}s)...`
                : 'Executar Ciclo Agora (Tick)'}
            </Button>
            {onOpenCopilot && (
              <Button
                variant="contained"
                size="small"
                color="primary"
                startIcon={<Sparkles size={14} />}
                onClick={onOpenCopilot}
                sx={{ textTransform: 'none', fontWeight: 700 }}
              >
                Abrir Comandante SRE
              </Button>
            )}
          </Stack>
        </Stack>
      </CardContent>
    </Card>
  );
};
