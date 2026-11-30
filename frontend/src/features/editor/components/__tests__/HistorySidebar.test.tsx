import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { DocumentSnapshot } from '../../types/collab.types';
import { extractSnapshotMeta, HistorySidebar } from '../HistorySidebar';

const sampleSnapshots: DocumentSnapshot[] = [
  {
    id: 'snap-3',
    documentId: 'doc-1',
    version: 5,
    content: '\\section{Revisado}',
    savedBy: 'Dra. Helena',
    reason: 'label:Submissão IEEE v1',
    manifest: {
      schemaVersion: 1,
      projectId: 'doc-1',
      projectVersion: 5,
      mainEntryPath: 'main.tex',
      label: 'Submissão IEEE v1',
      kind: 'manual',
      files: [],
    },
    createdAt: '2026-11-29T18:00:00.000Z',
  },
  {
    id: 'snap-2',
    documentId: 'doc-1',
    version: 4,
    content: '\\section{Rascunho}',
    savedBy: 'Dra. Helena',
    reason: 'session_checkpoint',
    createdAt: '2026-11-29T17:30:00.000Z',
  },
  {
    id: 'snap-1',
    documentId: 'doc-1',
    version: 1,
    content: '\\documentclass{article}',
    savedBy: 'Sistema',
    reason: 'versao_inicial',
    createdAt: '2026-11-29T16:00:00.000Z',
  },
];

describe('HistorySidebar - Sessões & Versões Nomeadas (Overleaf Labels)', () => {
  it('classifica metadados de snapshots rotulados, sessões e iniciais', () => {
    expect(extractSnapshotMeta(sampleSnapshots[0])).toEqual({
      customLabel: 'Submissão IEEE v1',
      isLabeled: true,
      reasonText: 'Versão nomeada',
    });
    expect(extractSnapshotMeta(sampleSnapshots[1])).toEqual({
      customLabel: null,
      isLabeled: false,
      reasonText: 'Sessão consolidada',
    });
    expect(extractSnapshotMeta(sampleSnapshots[2])).toEqual({
      customLabel: null,
      isLabeled: false,
      reasonText: 'Versão inicial',
    });
  });

  it('filtra entre Todas e Nomeadas e envia rótulo opcional ao salvar versão', async () => {
    const onManualFlush = vi.fn().mockResolvedValue(undefined);
    render(
      <HistorySidebar
        documentId="doc-1"
        snapshots={sampleSnapshots}
        onManualFlush={onManualFlush}
        isFlushing={false}
      />
    );

    expect(screen.getByText('Versão 5')).toBeTruthy();
    expect(screen.getByText('Versão 4')).toBeTruthy();
    expect(screen.getByText('Submissão IEEE v1')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Nomeadas \(1\)/i }));
    expect(screen.getByText('Versão 5')).toBeTruthy();
    expect(screen.queryByText('Versão 4')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /Salvar Versão/i }));
    const input = screen.getByLabelText('Rótulo da versão');
    fireEvent.change(input, { target: { value: 'Revisão Orientador' } });
    fireEvent.click(screen.getByRole('button', { name: /Confirmar Versão/i }));

    await waitFor(() => {
      expect(onManualFlush).toHaveBeenCalledWith('Revisão Orientador');
      expect(screen.queryByLabelText('Rótulo da versão')).toBeNull();
    });
  });
});
