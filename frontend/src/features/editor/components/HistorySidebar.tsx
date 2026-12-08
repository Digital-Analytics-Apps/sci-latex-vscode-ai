import { useMemo, useState } from 'react';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Chip from '@mui/material/Chip';
import Collapse from '@mui/material/Collapse';
import Paper from '@mui/material/Paper';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import ToggleButton from '@mui/material/ToggleButton';
import ToggleButtonGroup from '@mui/material/ToggleButtonGroup';
import Typography from '@mui/material/Typography';
import { CheckCircle2, Clock, GitCompare, HardDriveDownload, History, Tag } from 'lucide-react';
import { DeltaOperation, DocumentSnapshot } from '../types/collab.types';

export interface HistorySidebarProps {
  documentId: string;
  operations?: DeltaOperation[];
  snapshots: DocumentSnapshot[];
  onManualFlush: (label?: string) => Promise<void> | void;
  isFlushing: boolean;
  onCompareSnapshot?: (snapshot: DocumentSnapshot) => void;
}

export interface SnapshotDisplayMeta {
  customLabel: string | null;
  isLabeled: boolean;
  reasonText: string;
}

export function extractSnapshotMeta(snapshot: DocumentSnapshot): SnapshotDisplayMeta {
  const manifestLabel = snapshot.manifest?.label?.trim() || null;
  const reasonLabel = snapshot.reason.startsWith('label:')
    ? snapshot.reason.slice(6).trim() || null
    : null;
  const customLabel = manifestLabel || reasonLabel;
  const isLabeled = Boolean(
    customLabel || snapshot.reason === 'manual' || snapshot.manifest?.kind === 'manual'
  );

  let reasonText = snapshot.reason;
  if (customLabel) {
    reasonText = 'Versão nomeada';
  } else if (snapshot.reason === 'versao_inicial') {
    reasonText = 'Versão inicial';
  } else if (snapshot.reason === 'manual') {
    reasonText = 'Versão manual';
  } else if (snapshot.reason === 'session_checkpoint' || snapshot.reason.startsWith('session_')) {
    reasonText = 'Sessão consolidada';
  } else if (snapshot.reason.startsWith('rollback_snapshot_')) {
    reasonText = 'Restauração de versão';
  } else if (snapshot.reason.startsWith('checkpoint_')) {
    reasonText = 'Salvamento automático';
  }

  return { customLabel, isLabeled, reasonText };
}

function formatSnapshotDate(dateStr: string): string {
  try {
    const d = new Date(dateStr);
    const dateFormatted = d.toLocaleDateString([], {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
    });
    const timeFormatted = d.toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    return `${dateFormatted} às ${timeFormatted}`;
  } catch {
    return dateStr;
  }
}

export function HistorySidebar({
  snapshots,
  onManualFlush,
  isFlushing,
  onCompareSnapshot,
}: HistorySidebarProps) {
  const [filterMode, setFilterMode] = useState<'all' | 'labeled'>('all');
  const [showLabelForm, setShowLabelForm] = useState(false);
  const [labelInput, setLabelInput] = useState('');

  const labeledCount = useMemo(
    () => snapshots.filter((s) => extractSnapshotMeta(s).isLabeled).length,
    [snapshots]
  );

  const visibleSnapshots = useMemo(() => {
    if (filterMode === 'labeled') {
      return snapshots.filter((s) => extractSnapshotMeta(s).isLabeled);
    }
    return snapshots;
  }, [filterMode, snapshots]);

  const handleConfirmSaveVersion = async () => {
    const trimmed = labelInput.trim();
    await onManualFlush(trimmed || undefined);
    setLabelInput('');
    setShowLabelForm(false);
  };

  return (
    <Box
      component="aside"
      sx={{
        width: 360,
        backgroundColor: 'background.paper',
        borderLeft: 1,
        borderColor: 'divider',
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        overflow: 'hidden',
      }}
    >
      {/* Header da Sidebar */}
      <Box
        sx={{
          minHeight: 48,
          px: 2,
          py: 1,
          borderBottom: 1,
          borderColor: 'divider',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          backgroundColor: 'background.paper',
        }}
      >
        <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
          <History size={18} style={{ color: 'var(--mui-palette-primary-main)' }} />
          <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>
            Histórico de Versões
          </Typography>
          <Chip
            size="small"
            label={snapshots.length}
            sx={{
              height: 20,
              fontWeight: 600,
              backgroundColor: 'action.hover',
            }}
          />
        </Stack>

        <Button
          size="small"
          variant={showLabelForm ? 'contained' : 'outlined'}
          onClick={() => setShowLabelForm((prev) => !prev)}
          disabled={isFlushing}
          startIcon={<HardDriveDownload size={13} />}
          sx={{
            height: 28,
            px: 1.25,
            textTransform: 'none',
          }}
        >
          {isFlushing ? 'Salvando...' : 'Salvar Versão'}
        </Button>
      </Box>

      {/* Formulário retrátil para Rótulo de Versão (Overleaf Labels) */}
      <Collapse in={showLabelForm} unmountOnExit>
        <Box
          sx={{
            px: 2,
            py: 1.5,
            borderBottom: 1,
            borderColor: 'divider',
            backgroundColor: 'action.hover',
          }}
        >
          <Typography variant="caption" sx={{ color: 'text.secondary', display: 'block', mb: 1 }}>
            Rótulo opcional para identificar este marco editorial:
          </Typography>
          <TextField
            fullWidth
            size="small"
            value={labelInput}
            placeholder="Ex: Revisão da Introdução, Pré-submissão IEEE..."
            onChange={(e) => setLabelInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !isFlushing) {
                e.preventDefault();
                void handleConfirmSaveVersion();
              } else if (e.key === 'Escape') {
                setShowLabelForm(false);
              }
            }}
            slotProps={{
              htmlInput: {
                maxLength: 80,
                'aria-label': 'Rótulo da versão',
              },
            }}
            sx={{ mb: 1, backgroundColor: 'background.paper' }}
          />
          <Stack direction="row" spacing={1} sx={{ justifyContent: 'flex-end' }}>
            <Button
              size="small"
              variant="text"
              onClick={() => {
                setShowLabelForm(false);
                setLabelInput('');
              }}
              disabled={isFlushing}
              sx={{ textTransform: 'none' }}
            >
              Cancelar
            </Button>
            <Button
              size="small"
              variant="contained"
              onClick={() => {
                void handleConfirmSaveVersion();
              }}
              disabled={isFlushing}
              startIcon={<Tag size={12} />}
              sx={{ textTransform: 'none' }}
            >
              {isFlushing ? 'Gravando...' : 'Confirmar Versão'}
            </Button>
          </Stack>
        </Box>
      </Collapse>

      {/* Filtro Todas vs. Versões Nomeadas */}
      <Box
        sx={{
          px: 2,
          py: 1,
          borderBottom: 1,
          borderColor: 'divider',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 1,
        }}
      >
        <ToggleButtonGroup
          size="small"
          exclusive
          fullWidth
          value={filterMode}
          onChange={(_, next: 'all' | 'labeled' | null) => {
            if (next) setFilterMode(next);
          }}
          aria-label="Filtro de histórico de versões"
        >
          <ToggleButton value="all" sx={{ py: 0.5, textTransform: 'none' }}>
            Todas ({snapshots.length})
          </ToggleButton>
          <ToggleButton value="labeled" sx={{ py: 0.5, textTransform: 'none' }}>
            Nomeadas ({labeledCount})
          </ToggleButton>
        </ToggleButtonGroup>
      </Box>

      {/* Lista de Versões / Snapshots no Banco */}
      <Box
        sx={{
          flex: 1,
          overflowY: 'auto',
          p: 1.5,
          display: 'flex',
          flexDirection: 'column',
          gap: 1,
        }}
      >
        {visibleSnapshots.length === 0 ? (
          <Box
            sx={{
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              height: '100%',
              p: 3,
              textAlign: 'center',
              color: 'text.secondary',
            }}
          >
            <Clock size={32} style={{ opacity: 0.4, marginBottom: 8 }} />
            <Typography variant="body2" sx={{ fontWeight: 600, mb: 0.5 }}>
              {filterMode === 'labeled'
                ? 'Nenhuma versão nomeada ainda'
                : 'Nenhuma versão registrada'}
            </Typography>
            <Typography variant="caption">
              {filterMode === 'labeled'
                ? 'Clique em "Salvar Versão" para rotular marcos importantes do artigo.'
                : 'O texto é salvo automaticamente a cada 3s; versões são consolidadas por sessão ou via "Salvar Versão".'}
            </Typography>
          </Box>
        ) : (
          visibleSnapshots.map((s) => {
            const isLatest = snapshots[0]?.id === s.id;
            const meta = extractSnapshotMeta(s);

            return (
              <Paper
                key={s.id}
                variant="outlined"
                sx={{
                  p: 1.5,
                  backgroundColor: isLatest ? 'action.hover' : 'background.default',
                  borderColor: isLatest ? 'primary.main' : 'divider',
                  borderRadius: 1.5,
                  '&:hover': {
                    borderColor: 'primary.light',
                  },
                }}
              >
                <Box
                  sx={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    mb: 0.5,
                    gap: 1,
                  }}
                >
                  <Stack
                    direction="row"
                    spacing={0.75}
                    sx={{ alignItems: 'center', flexWrap: 'wrap' }}
                  >
                    <Typography variant="body2" sx={{ fontWeight: 700, color: 'primary.main' }}>
                      Versão {s.version}
                    </Typography>
                    {isLatest && (
                      <Chip
                        icon={<CheckCircle2 size={11} />}
                        label="Atual"
                        size="small"
                        color="primary"
                        variant="outlined"
                        sx={{ height: 20, fontWeight: 600 }}
                      />
                    )}
                  </Stack>
                  <Typography variant="caption" sx={{ color: 'text.secondary' }}>
                    {formatSnapshotDate(s.createdAt)}
                  </Typography>
                </Box>

                {meta.customLabel && (
                  <Box sx={{ mt: 0.5, mb: 0.5 }}>
                    <Chip
                      icon={<Tag size={11} />}
                      label={meta.customLabel}
                      size="small"
                      color="secondary"
                      variant="outlined"
                      sx={{ height: 22, fontWeight: 600, maxWidth: '100%' }}
                    />
                  </Box>
                )}

                <Stack direction="row" spacing={0.75} sx={{ alignItems: 'center', mt: 0.5 }}>
                  <Typography variant="caption" sx={{ color: 'text.secondary' }}>
                    Autor:
                  </Typography>
                  <Typography
                    component="span"
                    variant="caption"
                    sx={{ fontWeight: 600, color: 'text.primary' }}
                  >
                    {s.savedBy || 'Sistema'}
                  </Typography>
                  <Typography variant="caption" sx={{ color: 'text.disabled' }}>
                    •
                  </Typography>
                  <Typography variant="caption" sx={{ color: 'text.secondary' }}>
                    {meta.reasonText}
                  </Typography>
                </Stack>

                <Box
                  sx={{
                    mt: 1,
                    display: 'flex',
                    justifyContent: 'flex-end',
                    gap: 1,
                  }}
                >
                  <Button
                    size="small"
                    variant="outlined"
                    startIcon={<GitCompare size={12} />}
                    onClick={() => onCompareSnapshot?.(s)}
                    sx={{ height: 26, px: 1, textTransform: 'none' }}
                  >
                    Comparar com Atual
                  </Button>
                </Box>
              </Paper>
            );
          })
        )}
      </Box>
    </Box>
  );
}
