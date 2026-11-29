import Box from '@mui/material/Box';
import Stack from '@mui/material/Stack';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  CloudUpload,
  Code2,
  UserCheck,
  WifiOff,
} from 'lucide-react';
import { UiLanguage } from '../../../types/settings';
import { getTranslations } from '../../../utils/i18n';
import { SaveStatus } from '../types/collab.types';

export interface EditorStatusBarProps {
  saveStatus: SaveStatus;
  lastSavedAt: string | null;
  activeEditor: { userName: string; color: string; action: string } | null;
  uiLanguage?: UiLanguage;
  grammarError?: string | null;
}

export function EditorStatusBar({
  saveStatus,
  lastSavedAt,
  activeEditor,
  uiLanguage = 'pt-BR',
  grammarError = null,
}: EditorStatusBarProps) {
  const t = getTranslations(uiLanguage).statusBar;

  return (
    <Box
      sx={{
        height: 36,
        px: 1.5,
        backgroundColor: 'background.paper',
        borderBottom: 1,
        borderColor: 'divider',
        display: 'flex',
        justifyContent: 'space-between',
        alignItems: 'center',
        fontSize: '0.8rem',
      }}
    >
      <Stack direction="row" spacing={1.2} sx={{ alignItems: 'center' }}>
        <Stack
          direction="row"
          spacing={0.5}
          sx={{
            alignItems: 'center',
            color: 'text.primary',
            fontWeight: 600,
            fontSize: '0.78rem',
          }}
        >
          <Code2 size={15} style={{ color: 'var(--mui-palette-primary-main)' }} />
          <Typography component="span" sx={{ fontSize: '0.78rem', fontWeight: 600 }}>
            LaTeX (sTeX)
          </Typography>
        </Stack>

        <Typography component="span" sx={{ color: 'divider' }}>
          •
        </Typography>

        {saveStatus === 'offline' && (
          <Stack
            direction="row"
            spacing={0.4}
            sx={{
              alignItems: 'center',
              color: '#ef4444',
              fontSize: '0.75rem',
              fontWeight: 600,
            }}
          >
            <WifiOff size={13} />
            <Typography component="span" sx={{ fontSize: '0.75rem' }}>
              {t.offlineLabel}
            </Typography>
          </Stack>
        )}

        {saveStatus === 'synced' && (
          <Stack
            direction="row"
            spacing={0.4}
            sx={{
              alignItems: 'center',
              color: '#10b981',
              fontSize: '0.75rem',
              fontWeight: 500,
            }}
          >
            <CheckCircle2 size={13} />
            <Typography component="span" sx={{ fontSize: '0.75rem' }}>
              {t.syncedLabel}
            </Typography>
          </Stack>
        )}

        {saveStatus === 'pending_debounce' && (
          <Stack
            direction="row"
            spacing={0.4}
            sx={{
              alignItems: 'center',
              color: '#f59e0b',
              fontSize: '0.75rem',
              fontWeight: 500,
            }}
          >
            <Clock size={13} />
            <Typography component="span" sx={{ fontSize: '0.75rem' }}>
              {t.pendingLabel}
            </Typography>
          </Stack>
        )}

        {saveStatus === 'saving' && (
          <Stack
            direction="row"
            spacing={0.4}
            sx={{
              alignItems: 'center',
              color: '#3b82f6',
              fontSize: '0.75rem',
              fontWeight: 500,
            }}
          >
            <CloudUpload size={13} />
            <Typography component="span" sx={{ fontSize: '0.75rem' }}>
              {t.savingLabel}
            </Typography>
          </Stack>
        )}

        <Typography sx={{ color: 'text.secondary', fontSize: '0.73rem' }}>
          {saveStatus === 'offline'
            ? t.offlineDesc
            : lastSavedAt
              ? `${t.savedAt} ${lastSavedAt}`
              : t.syncedLabel}
        </Typography>

        {activeEditor && (
          <Box
            sx={{
              display: 'flex',
              alignItems: 'center',
              gap: 0.5,
              backgroundColor: 'background.paper',
              border: 1,
              borderColor: activeEditor.color,
              px: 0.8,
              py: 0.2,
              borderRadius: 2,
              color: activeEditor.color,
              fontSize: '0.72rem',
              fontWeight: 600,
            }}
          >
            <UserCheck size={12} />
            <Typography
              component="span"
              sx={{ fontSize: '0.72rem', fontWeight: 600, color: 'inherit' }}
            >
              {activeEditor.userName} {activeEditor.action}
            </Typography>
          </Box>
        )}
      </Stack>

      {grammarError && (
        <Tooltip title={grammarError}>
          <Stack
            direction="row"
            spacing={0.5}
            sx={{
              alignItems: 'center',
              color: 'error.main',
              fontSize: '0.73rem',
              fontWeight: 600,
              cursor: 'help',
            }}
          >
            <AlertTriangle size={13} />
            <Typography component="span" sx={{ fontSize: '0.73rem', fontWeight: 600 }}>
              {uiLanguage === 'en' ? 'Spellcheck error' : 'Erro no corretor'}
            </Typography>
          </Stack>
        </Tooltip>
      )}
    </Box>
  );
}
