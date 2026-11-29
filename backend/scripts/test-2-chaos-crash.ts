import { execSync } from 'child_process';
import { ChangeSet, EditorState } from '@codemirror/state';
import { collab, getSyncedVersion, receiveUpdates, sendableUpdates } from '@codemirror/collab';
import WebSocket from 'ws';
import { prisma } from '../src/db/prisma';
import {
  BENCH_HTTP_URL,
  connectCollabWebSocket,
  createIsolatedTestProjectAndAuth,
  waitForBackendHealth,
} from './collab-test-helpers';

const CONTAINER_NAME = process.env.BENCH_BACKEND_CONTAINER || 'sci_latex_backend';

export async function runChaosCrashTest(): Promise<void> {
  console.log('\n======================================================');
  console.log('TESTE 2: Chaos Engineering - Graceful Shutdown (SIGTERM) & Persistencia PG');
  console.log('======================================================');

  const ctx = await createIsolatedTestProjectAndAuth('chaos');
  let wsBefore: WebSocket | null = null;
  let wsAfter: WebSocket | null = null;
  const opsToSend = 15;
  const chaosTag = `CHAOS-${Date.now()}`;

  try {
    // 1. Conecta cliente autenticado antes do SIGTERM
    const conn1 = await connectCollabWebSocket(ctx.projectId, ctx.accessToken);
    wsBefore = conn1.ws;
    let epoch = conn1.syncInit.collabEpoch;
    let state = EditorState.create({
      doc: conn1.syncInit.document.content,
      extensions: [
        collab({ startVersion: conn1.syncInit.version, clientID: `chaos-client-${chaosTag}` }),
      ],
    });

    let persistenceAcks = 0;
    let pendingAckResolve: (() => void) | undefined;

    wsBefore.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        if (msg.type === 'PULL_UPDATES_RESPONSE' && msg.file === 'main.tex') {
          if (typeof msg.epoch === 'string' && msg.epoch.length > 0) {
            epoch = msg.epoch;
          }
          const synced = getSyncedVersion(state);
          const fromVersion = typeof msg.fromVersion === 'number' ? msg.fromVersion : synced;
          const rawUpdates = Array.isArray(msg.updates) ? msg.updates : [];
          if (fromVersion <= synced && fromVersion + rawUpdates.length > synced) {
            const delta = rawUpdates
              .slice(synced - fromVersion)
              .map((u: { clientID: string; changes: unknown }) => ({
                clientID: u.clientID,
                changes: ChangeSet.fromJSON(u.changes),
              }));
            if (delta.length > 0) {
              state = state.update(receiveUpdates(state, delta)).state;
              if (sendableUpdates(state).length === 0) {
                const resolve = pendingAckResolve;
                pendingAckResolve = undefined;
                resolve?.();
              }
            }
          }
        } else if (msg.type === 'PERSISTENCE_ACK') {
          persistenceAcks++;
        } else if (msg.type === 'ERROR') {
          console.warn('[Chaos Pre-SIGTERM WS ERROR]:', msg.code, msg.message);
        }
      } catch {
        // Ignora pacotes nao-JSON
      }
    });

    // 2. Injeta rajada rapida de edicoes antes do checkpoint periodico de 3s
    for (let i = 0; i < opsToSend; i++) {
      const insertPos = Math.max(0, state.doc.length - 15);
      const text = `% [${chaosTag}:op${i}]\n`;
      state = state.update({ changes: { from: insertPos, to: insertPos, insert: text } }).state;
      const sendable = sendableUpdates(state);

      if (sendable.length > 0) {
        const ackPromise = new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`Timeout ACK op ${i}`)), 8000);
          pendingAckResolve = () => {
            clearTimeout(timer);
            resolve();
          };
        });

        wsBefore.send(
          JSON.stringify({
            type: 'PUSH_UPDATES',
            file: 'main.tex',
            version: getSyncedVersion(state),
            epoch,
            updates: sendable.map((u) => ({
              clientID: u.clientID,
              changes: u.changes.toJSON(),
            })),
          })
        );
        await ackPromise;
      }
    }

    const expectedVersion = getSyncedVersion(state);
    const expectedText = state.doc.toString();
    console.log(
      `[OK] ${opsToSend} operacoes aceitas pela autoridade em RAM (v${expectedVersion}, persistenceAcks=${persistenceAcks})`
    );

    // Fecha referencia antiga limpa antes do kill para evitar ruido de reconnect
    wsBefore.close();
    wsBefore = null;

    // 3. Dispara SIGTERM no container backend (testa graceful shutdown flush -> PostgreSQL)
    console.log(`[CHAOS] Enviando SIGTERM ao container ${CONTAINER_NAME}...`);
    execSync(`docker kill -s SIGTERM ${CONTAINER_NAME}`, { stdio: 'pipe' });

    // Aguarda encerramento completo do container (tsx watch pode levar ate 5-10s para sair)
    const stopDeadline = Date.now() + 15000;
    while (Date.now() < stopDeadline) {
      const running = execSync(`docker inspect -f "{{.State.Running}}" ${CONTAINER_NAME}`, {
        encoding: 'utf-8',
      }).trim();
      if (running === 'false') {
        break;
      }
      await new Promise((r) => setTimeout(r, 250));
    }

    console.log(`[CHAOS] Subindo container ${CONTAINER_NAME}...`);
    execSync(`docker start ${CONTAINER_NAME}`, { stdio: 'pipe' });

    const healthy = await waitForBackendHealth(BENCH_HTTP_URL, 30000);
    if (!healthy) {
      throw new Error(`Backend ${CONTAINER_NAME} nao respondeu /health em 30s apos reinicio.`);
    }
    console.log('[OK] Backend saudavel novamente apos SIGTERM + restart.');

    // 4. Verifica persistencia no PostgreSQL (Estado 3) + novo SYNC_INIT apos cold start
    const dbProject = await prisma.project.findUnique({
      where: { id: ctx.projectId },
      select: { currentVersion: true },
    });
    const dbFile = await prisma.projectFile.findUnique({
      where: { projectId_path: { projectId: ctx.projectId, path: 'main.tex' } },
      select: { content: true },
    });
    const conn2 = await connectCollabWebSocket(ctx.projectId, ctx.accessToken);
    wsAfter = conn2.ws;

    const recoveredCollabVersion = conn2.syncInit.version;
    const recoveredContent = conn2.syncInit.document.content;
    const recoveredEpoch = conn2.syncInit.collabEpoch;

    let missingOps = 0;
    for (let i = 0; i < opsToSend; i++) {
      if (!recoveredContent.includes(`[${chaosTag}:op${i}]`)) {
        missingOps++;
      }
    }

    console.log('\n--- Resultados do Teste Chaos Recovery (3 Estados) ---');
    console.log(`Versao collab pre-crash (RAM) : v${expectedVersion}`);
    console.log(
      `Versao checkpoint no Postgres : v${dbProject?.currentVersion ?? 'null'} (inicial=v${ctx.initialVersion})`
    );
    console.log(
      `Versao collab pos-crash (novo epoch): v${recoveredCollabVersion} (epoch=${recoveredEpoch})`
    );
    console.log(`Operacoes perdidas            : ${missingOps}/${opsToSend}`);
    console.log(
      `Texto DB == esperado          : ${dbFile?.content === expectedText ? 'SIM' : 'NAO'}`
    );
    console.log(
      `Texto SYNC_INIT == esperado   : ${recoveredContent === expectedText ? '100% PRESERVADO' : 'DIFERENTE'}`
    );

    if (recoveredEpoch === epoch) {
      throw new Error(
        `Esperado novo collabEpoch apos reinicio do backend, manteve ${recoveredEpoch}`
      );
    }
    if (!dbProject || dbProject.currentVersion <= ctx.initialVersion) {
      throw new Error(
        `Checkpoint SIGTERM nao persistiu no PostgreSQL (currentVersion=${dbProject?.currentVersion})`
      );
    }
    if (missingOps > 0 || dbFile?.content !== expectedText || recoveredContent !== expectedText) {
      throw new Error(
        `Perda de dados detectada apos SIGTERM! missingOps=${missingOps}, dbMatch=${dbFile?.content === expectedText}, syncMatch=${recoveredContent === expectedText}`
      );
    }

    console.log(
      '[PASS] Teste 2 concluido: Graceful shutdown persistiu Estado 2 -> Estado 3 sem perda de dados.'
    );
  } finally {
    if (
      wsBefore &&
      (wsBefore.readyState === WebSocket.OPEN || wsBefore.readyState === WebSocket.CONNECTING)
    ) {
      wsBefore.close();
    }
    if (
      wsAfter &&
      (wsAfter.readyState === WebSocket.OPEN || wsAfter.readyState === WebSocket.CONNECTING)
    ) {
      wsAfter.close();
    }
    await ctx.cleanup();
  }
}

if (require.main === module) {
  runChaosCrashTest()
    .then(async () => {
      await prisma.$disconnect();
      process.exit(0);
    })
    .catch(async (err) => {
      console.error('[TESTE 2 FALHOU]:', err);
      await prisma.$disconnect();
      process.exit(1);
    });
}
