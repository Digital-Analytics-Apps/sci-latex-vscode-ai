import { randomUUID } from 'crypto';
import { prisma } from '../src/db/prisma';
import { redisService } from '../src/infra/redis/redis.service';
import { PrismaDocumentsRepository } from '../src/modules/documents/documents.repository';
import { createIsolatedDbProject } from './collab-test-helpers';

async function waitForRedisReady(timeoutMs: number = 3000): Promise<void> {
  const started = Date.now();
  while (!redisService.isReady && Date.now() - started < timeoutMs) {
    await new Promise((r) => setTimeout(r, 50));
  }
  if (!redisService.isReady) {
    throw new Error('Redis nao ficou pronto a tempo para validar fencing distributed lease.');
  }
}

export async function runFencingTokenTest(): Promise<void> {
  console.log('\n======================================================');
  console.log('TESTE 3: Split-Brain Protection & Fencing Token (Redis + PostgreSQL)');
  console.log('======================================================');

  await waitForRedisReady();

  const repo = new PrismaDocumentsRepository();
  const ctx = await createIsolatedDbProject('fencing');
  const podA = `pod-alpha-${randomUUID().slice(0, 6)}`;
  const podB = `pod-beta-${randomUUID().slice(0, 6)}`;

  try {
    // ----------------------------------------------------------
    // FASE A: Exclusividade e Renovacao Atomica de Lease no Redis
    // ----------------------------------------------------------
    const leaseA = await redisService.acquireDocumentLease(
      ctx.projectId,
      podA,
      1,
      'http://10.0.0.10:3333'
    );
    if (!leaseA.acquired || leaseA.ownerId !== podA) {
      throw new Error(`Pod A deveria adquirir lease inicial: ${JSON.stringify(leaseA)}`);
    }
    console.log(`[OK] Redis lease adquirido por ${podA} (redisGen=${leaseA.generation})`);

    const blockedB = await redisService.acquireDocumentLease(
      ctx.projectId,
      podB,
      5,
      'http://10.0.0.11:3333'
    );
    if (blockedB.acquired || blockedB.ownerId !== podA) {
      throw new Error(
        `Pod B deveria ser bloqueado enquanto Pod A detem lease: ${JSON.stringify(blockedB)}`
      );
    }
    console.log(`[OK] Pod B corretamente impedido no Redis (owner atual=${blockedB.ownerId})`);

    const renewA = await redisService.renewDocumentLease(ctx.projectId, podA, 1);
    const renewB = await redisService.renewDocumentLease(ctx.projectId, podB, 1);
    if (!renewA || renewB) {
      throw new Error(`Falha na renovacao atomica Lua: renewA=${renewA}, renewB=${renewB}`);
    }
    console.log('[OK] Renovacao Lua validada: Pod A=true, Pod B=false');

    // Simula expiracao do lease de Pod A (particao/crash sem release explicito)
    await new Promise((r) => setTimeout(r, 1200));

    const leaseB = await redisService.acquireDocumentLease(
      ctx.projectId,
      podB,
      5,
      'http://10.0.0.11:3333'
    );
    if (!leaseB.acquired || leaseB.generation <= leaseA.generation) {
      throw new Error(`Pod B deveria adquirir lease com geracao maior: ${JSON.stringify(leaseB)}`);
    }
    const zombieRenewA = await redisService.renewDocumentLease(ctx.projectId, podA, 5);
    if (zombieRenewA) {
      throw new Error('Pod A zumbi nao deveria conseguir renovar lease apos failover para Pod B');
    }
    console.log(
      `[OK] Failover Redis apos TTL para ${podB} (redisGen=${leaseB.generation}) e zumbi A bloqueado`
    );

    // ----------------------------------------------------------
    // FASE B: Fencing Incondicional no PostgreSQL (ownerGeneration)
    // ----------------------------------------------------------
    const pgGenA = await repo.acquireOwnership(ctx.projectId);
    const v2 = ctx.initialVersion + 1;
    const contentV2 = '% Conteudo salvo pelo Pod A\n\\documentclass{article}\n';
    await repo.saveCheckpoint({
      documentId: ctx.projectId,
      version: v2,
      expectedOldVersion: ctx.initialVersion,
      ownerGeneration: pgGenA,
      mainEntryPath: 'main.tex',
      mainContent: contentV2,
      snapshot: {
        id: randomUUID(),
        documentId: ctx.projectId,
        version: v2,
        content: contentV2,
        savedBy: podA,
        reason: 'fencing_test_pod_a',
        createdAt: new Date().toISOString(),
      },
    });
    console.log(`[OK] Pod A persistiu v${v2} com pgGen=${pgGenA}`);

    const pgGenB = await repo.acquireOwnership(ctx.projectId);
    if (pgGenB <= pgGenA) {
      throw new Error(
        `ownerGeneration no Postgres nao incrementou: pgGenA=${pgGenA}, pgGenB=${pgGenB}`
      );
    }
    const v3 = v2 + 1;
    const contentV3 = '% Conteudo legitimo salvo pelo novo dono Pod B\n\\documentclass{article}\n';
    await repo.saveCheckpoint({
      documentId: ctx.projectId,
      version: v3,
      expectedOldVersion: v2,
      ownerGeneration: pgGenB,
      mainEntryPath: 'main.tex',
      mainContent: contentV3,
      snapshot: {
        id: randomUUID(),
        documentId: ctx.projectId,
        version: v3,
        content: contentV3,
        savedBy: podB,
        reason: 'fencing_test_pod_b',
        createdAt: new Date().toISOString(),
      },
    });
    console.log(`[OK] Pod B assumiu pgGen=${pgGenB} e persistiu v${v3}`);

    // Tentativa de escrita do Pod A Zumbi (token stale pgGenA)
    let zombieBlocked = false;
    try {
      await repo.saveCheckpoint({
        documentId: ctx.projectId,
        version: v3 + 1,
        expectedOldVersion: v3,
        ownerGeneration: pgGenA,
        mainEntryPath: 'main.tex',
        mainContent: '% SOBRESCRITA ZUMBI QUE DEVE SER BLOQUEADA',
        snapshot: {
          id: randomUUID(),
          documentId: ctx.projectId,
          version: v3 + 1,
          content: '% ZUMBI',
          savedBy: podA,
          reason: 'fencing_test_zombie_a',
          createdAt: new Date().toISOString(),
        },
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('Fencing Token Conflict')) {
        zombieBlocked = true;
        console.log(`[OK] Pod A Zumbi bloqueado pelo Postgres: ${msg}`);
      } else {
        throw err;
      }
    }

    if (!zombieBlocked) {
      throw new Error('FALHA CRITICA DE SPLIT-BRAIN: Pod A Zumbi conseguiu sobrescrever o banco!');
    }

    // Validacao adicional: versao monotona stale mesmo com pgGenB valido
    let staleVersionBlocked = false;
    try {
      await repo.saveCheckpoint({
        documentId: ctx.projectId,
        version: v3 + 1,
        expectedOldVersion: ctx.initialVersion, // versao antiga stale!
        ownerGeneration: pgGenB,
        mainEntryPath: 'main.tex',
        mainContent: '% VERSAO STALE',
        snapshot: {
          id: randomUUID(),
          documentId: ctx.projectId,
          version: v3 + 1,
          content: '% STALE',
          savedBy: podB,
          reason: 'fencing_test_stale_ver',
          createdAt: new Date().toISOString(),
        },
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('[Conflict]') || msg.includes('Concorrência otimista falhou')) {
        staleVersionBlocked = true;
        console.log(`[OK] Escrita com expectedOldVersion stale bloqueada: ${msg}`);
      } else {
        throw err;
      }
    }

    if (!staleVersionBlocked) {
      throw new Error('FALHA: Checkpoint aceitou expectedOldVersion desatualizado!');
    }

    // Confirma estado final intacto no PostgreSQL
    const finalFile = await prisma.projectFile.findUnique({
      where: { projectId_path: { projectId: ctx.projectId, path: 'main.tex' } },
      select: { content: true },
    });
    if (finalFile?.content !== contentV3) {
      throw new Error('Integridade comprometida: conteudo final no DB difere do Pod B');
    }
    console.log(
      '[PASS] Teste 3 concluido: Split-Brain Redis + Fencing Token Postgres 100% integro.'
    );
  } finally {
    await redisService.releaseDocumentLease(ctx.projectId, podA).catch(() => false);
    await redisService.releaseDocumentLease(ctx.projectId, podB).catch(() => false);
    await ctx.cleanup();
  }
}

if (require.main === module) {
  runFencingTokenTest()
    .then(async () => {
      await prisma.$disconnect();
      process.exit(0);
    })
    .catch(async (err) => {
      console.error('[TESTE 3 FALHOU]:', err);
      await prisma.$disconnect();
      process.exit(1);
    });
}
