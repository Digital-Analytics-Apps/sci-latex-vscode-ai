import { randomUUID } from 'crypto';
import WebSocket from 'ws';
import { prisma } from '../src/db/prisma';

export const BENCH_HTTP_URL = process.env.BENCH_HTTP_URL || 'http://localhost:3333';
export const BENCH_WS_URL = process.env.BENCH_WS_URL || 'ws://localhost:3333';

export interface IsolatedTestContext {
  projectId: string;
  userId: string;
  userName: string;
  accessToken: string;
  initialContent: string;
  initialVersion: number;
  cleanup: () => Promise<void>;
}

export interface SyncInitPayload {
  type: 'SYNC_INIT';
  version: number;
  collabEpoch: string;
  document: {
    id: string;
    mainEntryPath: string;
    content: string;
    version: number;
    collabEpoch?: string;
  };
  fileVersions?: Record<string, number>;
}

const DEFAULT_INITIAL_LATEX =
  '\\documentclass{article}\n\\begin{document}\nSCIA Benchmark Seed Document\n\\end{document}\n';

/**
 * Creates an isolated ephemeral user (via /auth/register + /auth/login) and an
 * ephemeral Project in Postgres so benchmarks never touch real user articles.
 */
export async function createIsolatedTestProjectAndAuth(
  label: string,
  initialContent: string = DEFAULT_INITIAL_LATEX,
  httpBase: string = BENCH_HTTP_URL
): Promise<IsolatedTestContext> {
  const suffix = randomUUID().slice(0, 8);
  const email = `bench-${label}-${suffix}@scia.local`;
  const password = `BenchPass-${suffix}!`;
  const name = `Bench ${label} ${suffix}`;

  const regRes = await fetch(`${httpBase}/api/v1/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, email, password, role: 'AUTHOR' }),
  });

  if (!regRes.ok) {
    const body = await regRes.text();
    throw new Error(`Falha ao registrar usuario de benchmark (${regRes.status}): ${body}`);
  }

  const loginRes = await fetch(`${httpBase}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });

  if (!loginRes.ok) {
    const body = await loginRes.text();
    throw new Error(`Falha ao autenticar usuario de benchmark (${loginRes.status}): ${body}`);
  }

  const loginData = (await loginRes.json()) as {
    accessToken: string;
    user: { id: string; name: string };
  };

  const project = await prisma.project.create({
    data: {
      name: `__bench_${label}_${suffix}`,
      description: 'Ephemeral isolated project for automated editor benchmark',
      coordinatorId: loginData.user.id,
      mainEntryPath: 'main.tex',
      currentVersion: 1,
      ownerGeneration: 0,
      files: {
        create: [
          {
            path: 'main.tex',
            fileType: 'text',
            mimeType: 'text/x-tex',
            sizeBytes: BigInt(Buffer.byteLength(initialContent, 'utf-8')),
            content: initialContent,
          },
        ],
      },
    },
  });

  const cleanup = async () => {
    await cleanupIsolatedTestData(project.id, loginData.user.id);
  };

  return {
    projectId: project.id,
    userId: loginData.user.id,
    userName: loginData.user.name,
    accessToken: loginData.accessToken,
    initialContent,
    initialVersion: 1,
    cleanup,
  };
}

/**
 * Creates an isolated ephemeral Project directly in Prisma (for DB/Redis-only tests
 * such as fencing split-brain verification that do not require an HTTP login).
 */
export async function createIsolatedDbProject(
  label: string,
  initialContent: string = DEFAULT_INITIAL_LATEX
): Promise<{
  projectId: string;
  initialVersion: number;
  ownerGeneration: number;
  cleanup: () => Promise<void>;
}> {
  const suffix = randomUUID().slice(0, 8);
  const project = await prisma.project.create({
    data: {
      name: `__bench_${label}_${suffix}`,
      description: 'Ephemeral isolated project for DB/Redis fencing benchmark',
      mainEntryPath: 'main.tex',
      currentVersion: 1,
      ownerGeneration: 0,
      files: {
        create: [
          {
            path: 'main.tex',
            fileType: 'text',
            mimeType: 'text/x-tex',
            sizeBytes: BigInt(Buffer.byteLength(initialContent, 'utf-8')),
            content: initialContent,
          },
        ],
      },
    },
  });

  return {
    projectId: project.id,
    initialVersion: project.currentVersion,
    ownerGeneration: project.ownerGeneration,
    cleanup: async () => {
      await cleanupIsolatedTestData(project.id);
    },
  };
}

/**
 * Deletes ephemeral benchmark project, snapshots, operations, files, sessions, and user.
 */
export async function cleanupIsolatedTestData(projectId: string, userId?: string): Promise<void> {
  try {
    await prisma.documentOperation.deleteMany({ where: { projectId } });
    await prisma.documentSnapshot.deleteMany({ where: { projectId } });
    await prisma.reviewComment.deleteMany({ where: { projectId } });
    await prisma.projectMember.deleteMany({ where: { projectId } });
    await prisma.projectFile.deleteMany({ where: { projectId } });
    await prisma.project.deleteMany({ where: { id: projectId } });
    if (userId) {
      await prisma.session.deleteMany({ where: { userId } });
      await prisma.user.deleteMany({ where: { id: userId } });
    }
  } catch (err) {
    console.warn(`[Bench Cleanup Warning] Falha ao limpar dados efemeros (${projectId}):`, err);
  }
}

/**
 * Issues a single-purpose 60s WebSocket ticket matching production auth flow.
 */
export async function issueWsTicket(
  projectId: string,
  accessToken: string,
  httpBase: string = BENCH_HTTP_URL
): Promise<string> {
  const res = await fetch(`${httpBase}/api/v1/documents/${projectId}/ws-ticket`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Falha ao emitir ws-ticket (${res.status}): ${body}`);
  }

  const data = (await res.json()) as { ticket: string };
  return data.ticket;
}

/**
 * Opens an authenticated WebSocket connection and waits for SYNC_INIT.
 */
export async function connectCollabWebSocket(
  projectId: string,
  accessToken: string,
  wsBase: string = BENCH_WS_URL,
  httpBase: string = BENCH_HTTP_URL
): Promise<{ ws: WebSocket; syncInit: SyncInitPayload }> {
  const ticket = await issueWsTicket(projectId, accessToken, httpBase);
  const ws = new WebSocket(
    `${wsBase}/ws/documents/${projectId}?ticket=${encodeURIComponent(ticket)}`
  );

  const syncInit = await new Promise<SyncInitPayload>((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error(`Timeout aguardando SYNC_INIT para projeto ${projectId}`));
    }, 10000);

    ws.on('error', (err) => {
      clearTimeout(timeout);
      reject(err);
    });

    ws.on('close', (code, reason) => {
      clearTimeout(timeout);
      reject(new Error(`WS fechou antes de SYNC_INIT (${code}: ${reason.toString()})`));
    });

    ws.on('message', function onInit(raw) {
      try {
        const msg = JSON.parse(raw.toString());
        if (msg.type === 'SYNC_INIT') {
          ws.off('message', onInit);
          clearTimeout(timeout);
          resolve(msg as SyncInitPayload);
        }
      } catch {
        // Ignora pacotes nao-JSON durante handshake
      }
    });
  });

  return { ws, syncInit };
}

/**
 * Polls /health until backend HTTP server responds 200 OK.
 */
export async function waitForBackendHealth(
  httpBase: string = BENCH_HTTP_URL,
  timeoutMs: number = 30000
): Promise<boolean> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const res = await fetch(`${httpBase}/health`);
      if (res.ok) {
        return true;
      }
    } catch {
      // Backend ainda inicializando
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}
