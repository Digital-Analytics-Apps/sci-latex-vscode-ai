import { env } from '../../../config/env';
import { getInternalMinioUrl } from '../../../infra/minio';
import { telemetryBus, TrafficTelemetryEvent } from '../../../infra/telemetry-bus';
import { defaultDocumentsRepository, IDocumentsRepository } from '../documents.repository';
import { CompileDocumentOptions } from '../documents.schema';
import { CollabEngineService } from './collab-engine.service';

export type TrafficEventInput = Omit<TrafficTelemetryEvent, 'id' | 'timestamp'>;

export interface ITelemetryPublisher {
  publishTrafficEvent(event: TrafficEventInput): void;
}

export class DefaultTelemetryPublisher implements ITelemetryPublisher {
  publishTrafficEvent(event: TrafficEventInput): void {
    telemetryBus.publishTrafficEvent(event);
  }
}

export class LatexCompilerService {
  constructor(
    private readonly documentsRepository: IDocumentsRepository = defaultDocumentsRepository,
    private readonly collabEngine: CollabEngineService,
    private readonly telemetryPublisher: ITelemetryPublisher = new DefaultTelemetryPublisher(),
    private readonly resolveMinioInternalUrl: (key: string) => string = getInternalMinioUrl
  ) {}

  async compileDocument(
    documentId: string,
    options?: Partial<CompileDocumentOptions>
  ): Promise<Buffer> {
    this.telemetryPublisher.publishTrafficEvent({
      flowType: 'COMPILATION',
      edgeId: 'e-frontend-backend',
      sourceNodeId: 'client-frontend',
      targetNodeId: 'backend-fastify',
      direction: 'forward',
      description: `Autor solicitou compilação LaTeX (Doc: ${documentId.slice(0, 8)}...)`,
      durationMs: 1200,
      particleColor: '#38bdf8',
    });

    const doc = await this.collabEngine.getDocument(documentId);
    const compilerUrl = env.COMPILER_URL;
    const projectFiles = await this.documentsRepository.listProjectFiles(documentId);
    const active = this.collabEngine.getActiveDoc(documentId);

    const filesPayload: Array<{
      path: string;
      type: 'text' | 'binary_url';
      content?: string;
      url?: string;
    }> = [
      {
        path: doc.mainEntryPath,
        type: 'text',
        content: doc.content,
      },
    ];

    for (const file of projectFiles) {
      if (file.path === doc.mainEntryPath) {
        continue;
      }
      const hotSecondary = active?.filesCollab.get(file.path);
      const effectiveContent = hotSecondary ? hotSecondary.doc.toString() : file.content;

      if (effectiveContent !== null && effectiveContent !== undefined) {
        filesPayload.push({
          path: file.path,
          type: 'text',
          content: effectiveContent,
        });
      } else if (file.storageKey) {
        filesPayload.push({
          path: file.path,
          type: 'binary_url',
          url: this.resolveMinioInternalUrl(file.storageKey),
        });
      }
    }

    this.telemetryPublisher.publishTrafficEvent({
      flowType: 'COMPILATION',
      edgeId: 'e-backend-compiler',
      sourceNodeId: 'backend-fastify',
      targetNodeId: 'compiler-worker',
      direction: 'forward',
      description: 'Fastify despachando manifesto tipado para Compiler TeX Live',
      durationMs: 1400,
      particleColor: '#f97316',
      processingNodeIds: ['compiler-worker'],
    });

    if (filesPayload.some((f) => f.type === 'binary_url')) {
      this.telemetryPublisher.publishTrafficEvent({
        flowType: 'COMPILATION',
        edgeId: 'e-compiler-minio',
        sourceNodeId: 'compiler-worker',
        targetNodeId: 'minio-storage',
        direction: 'forward',
        description: 'Compiler baixando figuras e assets do MinIO interno (:9000)',
        durationMs: 1200,
        particleColor: '#10b981',
        processingNodeIds: ['compiler-worker'],
      });
    }

    try {
      const response = await fetch(`${compilerUrl}/compile`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          documentId,
          mainEntry: doc.mainEntryPath,
          files: filesPayload,
          engine: options?.engine ?? 'pdflatex',
          draftMode: options?.draftMode ?? false,
          stopOnError: options?.stopOnError ?? false,
        }),
      });

      if (!response.ok) {
        const errorJson = (await response
          .json()
          .catch(() => ({ error: 'Falha na compilação' }))) as {
          error?: string;
          details?: string;
        };

        this.telemetryPublisher.publishTrafficEvent({
          flowType: 'COMPILATION',
          edgeId: 'e-backend-compiler',
          sourceNodeId: 'compiler-worker',
          targetNodeId: 'backend-fastify',
          direction: 'backward',
          description: `Falha na compilação TeX (${response.status})`,
          durationMs: 1500,
          particleColor: '#ef4444',
          processingNodeIds: [],
        });

        throw new Error(
          errorJson.details || errorJson.error || `Erro de compilação (${response.status})`
        );
      }

      const arrayBuffer = await response.arrayBuffer();

      this.telemetryPublisher.publishTrafficEvent({
        flowType: 'COMPILATION',
        edgeId: 'e-backend-compiler',
        sourceNodeId: 'compiler-worker',
        targetNodeId: 'backend-fastify',
        direction: 'backward',
        description: 'Compiler concluiu PDF com sucesso no sandbox TeX Live',
        durationMs: 1300,
        particleColor: '#22c55e',
        processingNodeIds: ['compiler-worker'],
      });

      setTimeout(() => {
        this.telemetryPublisher.publishTrafficEvent({
          flowType: 'COMPILATION',
          edgeId: 'e-frontend-backend',
          sourceNodeId: 'backend-fastify',
          targetNodeId: 'client-frontend',
          direction: 'backward',
          description: 'Fastify entregando PDF gerado para o navegador do autor',
          durationMs: 1200,
          particleColor: '#38bdf8',
          processingNodeIds: [],
        });
      }, 700);

      return Buffer.from(arrayBuffer);
    } catch (err) {
      this.telemetryPublisher.publishTrafficEvent({
        flowType: 'COMPILATION',
        edgeId: 'e-backend-compiler',
        sourceNodeId: 'compiler-worker',
        targetNodeId: 'backend-fastify',
        direction: 'backward',
        description: 'Exceção ou timeout no compilador TeX',
        durationMs: 1500,
        particleColor: '#ef4444',
        processingNodeIds: [],
      });
      throw err;
    }
  }
}
