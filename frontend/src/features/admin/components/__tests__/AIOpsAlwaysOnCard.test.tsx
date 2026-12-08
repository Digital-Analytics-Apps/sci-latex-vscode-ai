import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { aiopsApi } from '../../api/aiopsApi';
import { AIOpsAlwaysOnCard } from '../AIOpsAlwaysOnCard';

vi.mock('../../api/aiopsApi', () => ({
  aiopsApi: {
    getSentinelStatus: vi.fn(),
    triggerSentinelTick: vi.fn(),
    streamSentinelTick: vi.fn(),
    simulateSentinelAlert: vi.fn(),
  },
}));

describe('AIOpsAlwaysOnCard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('deve exibir contadores das 4 gavetas ACID, transmitir etapas ao vivo no Tick e renderizar link do Opik', async () => {
    vi.mocked(aiopsApi.getSentinelStatus).mockResolvedValue({
      pendingInbox: 2,
      processingInbox: 0,
      scheduledTimers: 3,
      pendingOutbox: 1,
      cooldownWindowMinutes: 15,
      maxFollowupsPerStage: 2,
    });

    vi.mocked(aiopsApi.streamSentinelTick).mockImplementation(async (onStep) => {
      onStep({
        phase: 'SPECIALIST_DELEGATED',
        actor: 'Especialista PostgreSQL 16 & PgBouncer',
        toolName: 'consult_postgres_specialist',
        message: 'Delegando investigação em quarentena para Especialista PostgreSQL',
        timestamp: '2026-12-07T16:00:00.000Z',
      });
      return {
        passiveAnomaliesEnqueued: 0,
        timersPromoted: 1,
        inboxOutcome: 'AUTO_RESOLVED',
        outboxFlushed: 1,
        specialistsConsulted: ['consult_postgres_specialist'],
        opikTraceId: '01a2516b-66be-7574-874c-bf912a87330c',
        opikTraceUrl: 'http://localhost:5174/api/v1/session/redirect/projects/?trace_id=01a2516b',
        durationMs: 1420,
      };
    });

    const queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });

    const onOpenCopilot = vi.fn();

    render(
      <QueryClientProvider client={queryClient}>
        <AIOpsAlwaysOnCard autoRefresh={false} onOpenCopilot={onOpenCopilot} />
      </QueryClientProvider>
    );

    await waitFor(() => {
      expect(screen.getByText('2 pendentes')).toBeDefined();
    });
    expect(screen.getByText('3 agendados')).toBeDefined();
    expect(screen.getByText('1 na fila')).toBeDefined();
    expect(screen.getByText('6 Especialistas')).toBeDefined();

    const tickButton = screen.getByText('Executar Ciclo Agora (Tick)');
    fireEvent.click(tickButton);

    await waitFor(() => {
      expect(
        screen.getByText(/Incidente validado pós-mitigação e resolvido automaticamente/)
      ).toBeDefined();
    });

    expect(
      screen.getByText(/Delegando investigação em quarentena para Especialista PostgreSQL/)
    ).toBeDefined();
    expect(screen.getByText('Ver Trace no Opik')).toBeDefined();
  });
});
