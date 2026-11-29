import { act, render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { CodeMirrorEditor, ResyncFileOptions } from '../CodeMirrorEditor';

describe('CodeMirrorEditor - Multi-aba e Resync seguro', () => {
  it('resyncListener com clearAll=true para main.tex não sobrescreve a aba secundária ativa', () => {
    const resyncRef: {
      current:
        | ((file: string, content: string, version: number, options?: ResyncFileOptions) => void)
        | null;
    } = { current: null };
    const actionsRef: {
      current: { getSyncedVersions: () => Record<string, number> } | null;
    } = { current: null };

    const baseProps = {
      saveStatus: 'synced' as const,
      lastSavedAt: null,
      remoteCursors: [],
      activeEditor: null,
      isConnected: true,
      collabEpoch: 'epoch-1',
      onCursorMove: vi.fn(),
      onRegisterActions: (actions: { getSyncedVersions: () => Record<string, number> } | null) => {
        actionsRef.current = actions;
      },
      onRegisterResyncListener: (
        listener:
          | ((file: string, content: string, version: number, options?: ResyncFileOptions) => void)
          | null
      ) => {
        resyncRef.current = listener;
      },
    };

    const { container, rerender } = render(
      <CodeMirrorEditor
        {...baseProps}
        activeFile="main.tex"
        content="MAIN CONTENT"
        collabVersion={0}
      />
    );

    // Troca para a aba secundária refs.bib
    rerender(
      <CodeMirrorEditor
        {...baseProps}
        activeFile="refs.bib"
        content="@article{bib}"
        collabVersion={0}
      />
    );

    expect(container.querySelector('.cm-content')?.textContent).toContain('@article{bib}');

    // Simula SYNC_INIT após mudança de epoch enviando resync da raiz com clearAll=true
    act(() => {
      resyncRef.current?.('main.tex', 'MAIN CONTENT', 0, {
        clearAll: true,
        preserveUnconfirmed: true,
      });
    });

    // A aba secundária ativa NÃO pode ter sido sobrescrita com "MAIN CONTENT"
    expect(container.querySelector('.cm-content')?.textContent).toContain('@article{bib}');
    expect(container.querySelector('.cm-content')?.textContent).not.toContain('MAIN CONTENT');

    // E ao chegar o resync específico de refs.bib, atualiza corretamente para o conteúdo de refs.bib
    act(() => {
      resyncRef.current?.('refs.bib', '@article{bib_v2}', 3, {
        clearAll: false,
        preserveUnconfirmed: true,
      });
    });

    expect(container.querySelector('.cm-content')?.textContent).toContain('@article{bib_v2}');
    expect(actionsRef.current?.getSyncedVersions()['refs.bib']).toBe(3);
  });
});
