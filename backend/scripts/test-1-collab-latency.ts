import { ChangeSet, EditorState } from '@codemirror/state';
import { collab, getSyncedVersion, receiveUpdates, sendableUpdates } from '@codemirror/collab';
import WebSocket from 'ws';
import { prisma } from '../src/db/prisma';
import { connectCollabWebSocket, createIsolatedTestProjectAndAuth } from './collab-test-helpers';

export interface LatencyBenchmarkConfig {
  numClients: number;
  opsPerClient: number;
  delayBetweenOpsMs: number;
}

interface SimClient {
  idx: number;
  clientID: string;
  ws: WebSocket;
  state: EditorState;
  epoch: string;
  pushInFlight: boolean;
  lastSentAt: number;
  pendingAckResolve?: () => void;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

export async function runLatencyBenchmark(
  config: LatencyBenchmarkConfig = { numClients: 5, opsPerClient: 15, delayBetweenOpsMs: 40 }
): Promise<void> {
  console.log('\n======================================================');
  console.log('TESTE 1: Benchmark de Latencia Colaborativa (@codemirror/collab OT)');
  console.log(
    `Clientes: ${config.numClients} | Ops/Cliente: ${config.opsPerClient} | Intervalo: ${config.delayBetweenOpsMs}ms`
  );
  console.log('======================================================');

  const ctx = await createIsolatedTestProjectAndAuth('latency');
  const clients: SimClient[] = [];
  const latenciesMs: number[] = [];
  let errorCount = 0;

  try {
    // 1. Conecta todos os clientes autenticados via ws-ticket
    for (let i = 0; i < config.numClients; i++) {
      const { ws, syncInit } = await connectCollabWebSocket(ctx.projectId, ctx.accessToken);
      const clientID = `bench-client-${i}-${Date.now()}`;
      const state = EditorState.create({
        doc: syncInit.document.content,
        extensions: [collab({ startVersion: syncInit.version, clientID })],
      });

      const client: SimClient = {
        idx: i,
        clientID,
        ws,
        state,
        epoch: syncInit.collabEpoch,
        pushInFlight: false,
        lastSentAt: 0,
      };

      ws.on('message', (raw) => {
        try {
          const msg = JSON.parse(raw.toString());
          if (msg.type === 'PULL_UPDATES_RESPONSE' && msg.file === 'main.tex') {
            if (typeof msg.epoch === 'string' && msg.epoch.length > 0) {
              client.epoch = msg.epoch;
            }
            const synced = getSyncedVersion(client.state);
            const fromVersion = typeof msg.fromVersion === 'number' ? msg.fromVersion : synced;
            const rawUpdates = Array.isArray(msg.updates) ? msg.updates : [];

            if (fromVersion <= synced && fromVersion + rawUpdates.length > synced) {
              const sliceStart = synced - fromVersion;
              const delta = rawUpdates
                .slice(sliceStart)
                .map((u: { clientID: string; changes: unknown }) => ({
                  clientID: u.clientID,
                  changes: ChangeSet.fromJSON(u.changes),
                }));

              if (delta.length > 0) {
                const hadUnconfirmed = sendableUpdates(client.state).length > 0;
                client.state = client.state.update(receiveUpdates(client.state, delta)).state;
                const remainingUnconfirmed = sendableUpdates(client.state).length;

                if (hadUnconfirmed && remainingUnconfirmed === 0 && client.pushInFlight) {
                  latenciesMs.push(performance.now() - client.lastSentAt);
                  client.pushInFlight = false;
                  const resolve = client.pendingAckResolve;
                  client.pendingAckResolve = undefined;
                  resolve?.();
                }
              }
            }
          } else if (msg.type === 'ERROR') {
            errorCount++;
            console.warn(`[Cliente ${client.idx}] Erro WS recebido:`, msg.code, msg.message);
          }
        } catch (err) {
          errorCount++;
          console.warn(`[Cliente ${client.idx}] Erro ao processar mensagem:`, err);
        }
      });

      clients.push(client);
    }

    console.log(`[OK] ${clients.length} clientes sincronizados no epoch ${clients[0].epoch}`);

    const totalExpectedOps = config.numClients * config.opsPerClient;
    const targetVersion = clients[0].state
      ? getSyncedVersion(clients[0].state) + totalExpectedOps
      : 1 + totalExpectedOps;
    const benchStart = performance.now();

    // 2. Dispara edicoes concorrentes respeitando o ciclo push/ack do @codemirror/collab
    await Promise.all(
      clients.map(async (client) => {
        for (let op = 0; op < config.opsPerClient; op++) {
          const docLen = client.state.doc.length;
          const insertPos = Math.min(docLen, Math.max(0, docLen - 15));
          const text = `% [C${client.idx}:op${op}]\n`;

          client.state = client.state.update({
            changes: { from: insertPos, to: insertPos, insert: text },
          }).state;

          const sendable = sendableUpdates(client.state);
          if (sendable.length > 0 && !client.pushInFlight) {
            client.pushInFlight = true;
            client.lastSentAt = performance.now();

            const ackPromise = new Promise<void>((resolve, reject) => {
              const t = setTimeout(
                () => reject(new Error(`Timeout ACK op ${op} no cliente ${client.idx}`)),
                10000
              );
              client.pendingAckResolve = () => {
                clearTimeout(t);
                resolve();
              };
            });

            client.ws.send(
              JSON.stringify({
                type: 'PUSH_UPDATES',
                file: 'main.tex',
                version: getSyncedVersion(client.state),
                epoch: client.epoch,
                updates: sendable.map((u) => ({
                  clientID: u.clientID,
                  changes: u.changes.toJSON(),
                })),
              })
            );

            await ackPromise;
          }

          if (config.delayBetweenOpsMs > 0) {
            await new Promise((r) => setTimeout(r, config.delayBetweenOpsMs));
          }
        }
      })
    );

    // 3. Aguarda todos os clientes convergirem para a versao final
    const convergenceDeadline = Date.now() + 10000;
    while (Date.now() < convergenceDeadline) {
      const allConverged = clients.every((c) => getSyncedVersion(c.state) >= targetVersion);
      if (allConverged) break;
      await new Promise((r) => setTimeout(r, 50));
    }

    const totalElapsedMs = performance.now() - benchStart;
    const sorted = [...latenciesMs].sort((a, b) => a - b);
    const docs = clients.map((c) => c.state.doc.toString());
    const uniqueDocs = new Set(docs).size;
    const versions = clients.map((c) => getSyncedVersion(c.state));

    console.log('\n--- Resultados do Benchmark OT ---');
    console.log(`Operacoes confirmadas : ${latenciesMs.length}/${totalExpectedOps}`);
    console.log(`Erros WS/Protocolo    : ${errorCount}`);
    console.log(`Tempo total           : ${totalElapsedMs.toFixed(1)} ms`);
    console.log(
      `Throughput efetivo    : ${((latenciesMs.length / totalElapsedMs) * 1000).toFixed(1)} ops/s`
    );
    console.log(`Latencia p50          : ${percentile(sorted, 50).toFixed(2)} ms`);
    console.log(`Latencia p95          : ${percentile(sorted, 95).toFixed(2)} ms`);
    console.log(`Latencia p99          : ${percentile(sorted, 99).toFixed(2)} ms`);
    console.log(`Latencia max          : ${(sorted[sorted.length - 1] ?? 0).toFixed(2)} ms`);
    console.log(`Versoes finais        : [${versions.join(', ')}] (esperado >= ${targetVersion})`);
    console.log(
      `Convergencia de texto : ${uniqueDocs === 1 ? '100% IDENTICO' : `DIVERGENTE (${uniqueDocs} variantes)`}`
    );

    if (errorCount > 0 || latenciesMs.length < totalExpectedOps || uniqueDocs !== 1) {
      throw new Error(
        `Benchmark falhou: errors=${errorCount}, acks=${latenciesMs.length}/${totalExpectedOps}, uniqueDocs=${uniqueDocs}`
      );
    }
  } finally {
    for (const c of clients) {
      if (c.ws.readyState === WebSocket.OPEN || c.ws.readyState === WebSocket.CONNECTING) {
        c.ws.close();
      }
    }
    await ctx.cleanup();
  }
}

if (require.main === module) {
  runLatencyBenchmark()
    .then(async () => {
      await prisma.$disconnect();
      process.exit(0);
    })
    .catch(async (err) => {
      console.error('[TESTE 1 FALHOU]:', err);
      await prisma.$disconnect();
      process.exit(1);
    });
}
