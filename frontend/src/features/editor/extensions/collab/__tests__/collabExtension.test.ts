import { describe, expect, it, vi } from 'vitest';
import { ChangeSet, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import {
  collab,
  getClientID,
  getSyncedVersion,
  receiveUpdates,
  sendableUpdates,
} from '@codemirror/collab';
import {
  ackCollabPushEffect,
  collabPushPlugin,
  collabSyncFacet,
  rebaseUnconfirmedOverContent,
  syncedDocField,
  syncedUpdatesAppliedEffect,
} from '../collabExtension';
import { commentsField, setCommentsEffect } from '../../comments/commentsExtension';

describe('collabPushPlugin - @codemirror/collab lifecycle', () => {
  it('mantém lock in-flight até receiveUpdates + ackCollabPushEffect e drena edições acumuladas', () => {
    const onPush = vi.fn().mockReturnValue(true);
    const parent = document.createElement('div');

    const state = EditorState.create({
      doc: 'Hello',
      extensions: [
        collab({ startVersion: 0 }),
        collabSyncFacet.of({
          onPush,
          isConnected: () => true,
          getActiveFile: () => 'main.tex',
          getCollabEpoch: () => 'epoch-1',
        }),
        collabPushPlugin,
      ],
    });

    const view = new EditorView({ state, parent });
    const clientID = getClientID(view.state);

    // 1. Primeira edição dispara PUSH_UPDATES e ativa lock in-flight
    view.dispatch({ changes: { from: 5, insert: '!' } });
    expect(onPush).toHaveBeenCalledTimes(1);
    expect(onPush).toHaveBeenLastCalledWith(
      'main.tex',
      0,
      [{ clientID, changes: ChangeSet.of([{ from: 5, insert: '!' }], 5).toJSON() }],
      'epoch-1'
    );

    // 2. Segunda edição durante o voo NÃO dispara novo push duplicado
    view.dispatch({ changes: { from: 6, insert: '?' } });
    expect(onPush).toHaveBeenCalledTimes(1);

    // 3. Servidor confirma apenas o primeiro update; cliente aplica receiveUpdates + ack
    const tr = receiveUpdates(view.state, [
      {
        clientID,
        changes: ChangeSet.of([{ from: 5, insert: '!' }], 5),
      },
    ]);
    const ackTr = tr.state.update({ effects: ackCollabPushEffect.of(undefined) });
    view.dispatch([tr, ackTr]);

    expect(getSyncedVersion(view.state)).toBe(1);
    // Deve drenar imediatamente o '?' acumulado durante o voo a partir da versão 1
    expect(onPush).toHaveBeenCalledTimes(2);
    expect(onPush).toHaveBeenLastCalledWith(
      'main.tex',
      1,
      [{ clientID, changes: ChangeSet.of([{ from: 6, insert: '?' }], 6).toJSON() }],
      'epoch-1'
    );

    view.destroy();
  });

  it('gera clientIDs distintos entre duas instâncias do mesmo editor/aba', () => {
    const s1 = EditorState.create({ doc: 'abc', extensions: [collab({ startVersion: 0 })] });
    const s2 = EditorState.create({ doc: 'abc', extensions: [collab({ startVersion: 0 })] });

    expect(getClientID(s1)).toBeTruthy();
    expect(getClientID(s2)).toBeTruthy();
    expect(getClientID(s1)).not.toBe(getClientID(s2));
  });

  it('rebaseUnconfirmedOverContent preserva edições locais não confirmadas quando collabEpoch muda', () => {
    const parent = document.createElement('div');
    const state = EditorState.create({
      doc: 'Hello World',
      extensions: [collab({ startVersion: 2 }), syncedDocField],
    });
    const view = new EditorView({ state, parent });
    const clientID = getClientID(view.state);

    // Servidor confirma uma alteração remota antes da desconexão ("Hello Big World")
    const remote = [
      { clientID: 'other-tab', changes: ChangeSet.of([{ from: 6, insert: 'Big ' }], 11) },
    ];
    const syncTr = receiveUpdates(view.state, remote);
    const trackTr = syncTr.state.update({ effects: syncedUpdatesAppliedEffect.of(remote) });
    view.dispatch([syncTr, trackTr]);
    expect(getSyncedVersion(view.state)).toBe(3);

    // Usuário digita offline ("!") sem confirmação (unconfirmed)
    view.dispatch({ changes: { from: view.state.doc.length, insert: '!' } });
    const pending = sendableUpdates(view.state);
    expect(pending).toHaveLength(1);
    expect(clientID).toBeTruthy();

    // Servidor reinicia com nova época e texto atualizado por outro autor ("Hi Big World")
    const rebased = rebaseUnconfirmedOverContent(
      view.state.field(syncedDocField),
      pending,
      'Hi Big World'
    );
    expect(rebased).not.toBeNull();

    const freshState = EditorState.create({
      doc: 'Hi Big World',
      extensions: [collab({ startVersion: 0 }), syncedDocField],
    });
    const freshView = new EditorView({ state: freshState, parent });
    freshView.dispatch({ changes: rebased! });

    expect(freshView.state.doc.toString()).toBe('Hi Big World!');
    expect(getSyncedVersion(freshView.state)).toBe(0);
    expect(sendableUpdates(freshView.state)).toHaveLength(1);

    view.destroy();
    freshView.destroy();
  });

  it('commentsField preserva posições remapeadas via mapPos ao receber atualização de metadados via setCommentsEffect', () => {
    const parent = document.createElement('div');
    const initialComment = {
      id: 'c-1',
      documentId: 'doc-1',
      file: 'main.tex',
      from: 6,
      to: 11,
      selectedText: 'World',
      userId: 'u-1',
      userName: 'Revisor',
      userColor: '#059669',
      content: 'Revisar termo',
      status: 'open' as const,
      createdAt: '10:00',
      replies: [],
    };

    const state = EditorState.create({
      doc: 'Hello World',
      extensions: [commentsField],
    });
    const view = new EditorView({ state, parent });

    view.dispatch({ effects: setCommentsEffect.of([initialComment]) });
    // Digitação local antes do comentário desloca +4 caracteres
    view.dispatch({ changes: { from: 0, insert: 'Top ' } });
    expect(view.state.field(commentsField).comments[0].from).toBe(10);
    expect(view.state.field(commentsField).comments[0].to).toBe(15);

    // Simula COMMENT_RESOLVED chegando do React state ainda com from/to antigos (6..11)
    view.dispatch({
      effects: setCommentsEffect.of([
        {
          ...initialComment,
          status: 'resolved',
        },
      ]),
    });

    const updated = view.state.field(commentsField).comments[0];
    expect(updated.status).toBe('resolved');
    expect(updated.from).toBe(10);
    expect(updated.to).toBe(15);

    view.destroy();
  });
});
