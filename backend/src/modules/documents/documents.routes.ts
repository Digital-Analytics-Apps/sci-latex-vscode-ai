import { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { Role } from '@prisma/client';
import { verifyJwt, verifyRole } from '../../middlewares/auth.middleware';
import { DocumentsController } from './documents.controller';
import {
  CompileDocumentBodySchema,
  CreateDocumentBodySchema,
  CreateFileBodySchema,
  DocumentOperationSchema,
  DocumentSchema,
  DocumentSnapshotSchema,
  FileParamsSchema,
  FlushDocumentBodySchema,
  GetDocumentParamsSchema,
  ProjectFileSchema,
  UpdateFileContentBodySchema,
} from './documents.schema';

const ErrorResponseSchema = z.object({ error: z.string() });
const AuthSecurity = [{ bearerAuth: [] }];

export const documentsRoutes: FastifyPluginAsyncZod = async (fastify) => {
  const controller = new DocumentsController();

  fastify.get(
    '/documents',
    {
      onRequest: [verifyJwt, verifyRole([Role.ADMIN, Role.MANAGER, Role.COORDINATOR])],
      schema: {
        tags: ['Documents'],
        summary: 'Listar documentos',
        security: AuthSecurity,
        response: {
          200: z.array(DocumentSchema),
          401: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) => controller.list(request, reply)
  );

  fastify.post(
    '/documents',
    {
      onRequest: [verifyJwt, verifyRole([Role.AUTHOR, Role.COORDINATOR, Role.MANAGER, Role.ADMIN])],
      schema: {
        tags: ['Documents'],
        summary: 'Criar novo documento',
        security: AuthSecurity,
        body: CreateDocumentBodySchema,
        response: {
          201: DocumentSchema,
        },
      },
    },
    async (request, reply) => controller.create(request.body, reply)
  );

  fastify.post(
    '/documents/upload-zip',
    {
      onRequest: [verifyJwt, verifyRole([Role.AUTHOR, Role.COORDINATOR, Role.MANAGER, Role.ADMIN])],
      schema: {
        tags: ['Documents'],
        summary: 'Criar novo artigo a partir do upload de pacote .zip (estilo Overleaf)',
        security: AuthSecurity,
        response: {
          201: DocumentSchema,
          400: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) => controller.createFromZip(request, reply)
  );

  fastify.get(
    '/documents/:documentId',
    {
      onRequest: [verifyJwt],
      schema: {
        tags: ['Documents'],
        summary: 'Obter documento por ID',
        security: AuthSecurity,
        params: GetDocumentParamsSchema,
        response: {
          200: DocumentSchema,
          401: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) =>
      controller.getById(request.params.documentId, request.user, reply, request)
  );

  fastify.post(
    '/documents/:documentId/ws-ticket',
    {
      onRequest: [verifyJwt],
      schema: {
        tags: ['Documents', 'Documents Collab'],
        summary: 'Emitir ticket efêmero de uso único para autenticação no WebSocket colaborativo',
        security: AuthSecurity,
        params: GetDocumentParamsSchema,
        response: {
          200: z.object({
            ticket: z.string(),
            expiresInSeconds: z.number(),
          }),
          401: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) => controller.issueWsTicket(request.params.documentId, request, reply)
  );

  fastify.get(
    '/documents/:documentId/history',
    {
      onRequest: [verifyJwt],
      schema: {
        tags: ['Documents'],
        summary: 'Obter histórico de snapshots e log de operações do documento',
        security: AuthSecurity,
        params: GetDocumentParamsSchema,
        response: {
          200: z.object({
            snapshots: z.array(DocumentSnapshotSchema),
            operations: z.array(DocumentOperationSchema),
          }),
          401: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) => controller.getHistory(request.params.documentId, request.user, reply)
  );

  fastify.post(
    '/documents/:documentId/flush',
    {
      onRequest: [verifyJwt],
      schema: {
        tags: ['Documents'],
        summary: 'Salvar versão manual/nomeada do documento no histórico',
        security: AuthSecurity,
        params: GetDocumentParamsSchema,
        body: FlushDocumentBodySchema.optional(),
        response: {
          200: z.object({
            message: z.string(),
            snapshot: DocumentSnapshotSchema.nullable(),
          }),
          401: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) =>
      controller.flush(request.params.documentId, request.user, request.body, reply, request)
  );

  fastify.post(
    '/documents/:documentId/compile',
    {
      onRequest: [verifyJwt],
      schema: {
        tags: ['Documents'],
        summary: 'Compilar documento LaTeX para PDF via micro-serviço TeX Live',
        security: AuthSecurity,
        params: GetDocumentParamsSchema,
        body: CompileDocumentBodySchema.optional(),
      },
    },
    async (request, reply) =>
      controller.compile(request.params.documentId, request.user, request.body, reply, request)
  );

  fastify.get(
    '/documents/:documentId/files',
    {
      onRequest: [verifyJwt],
      schema: {
        tags: ['Documents', 'Files'],
        summary: 'Listar arquivos do projeto LaTeX',
        security: AuthSecurity,
        params: GetDocumentParamsSchema,
        response: {
          200: z.array(ProjectFileSchema),
          401: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) =>
      controller.listFiles(request.params.documentId, request.user, reply, request)
  );

  fastify.post(
    '/documents/:documentId/files/upload',
    {
      onRequest: [verifyJwt],
      schema: {
        tags: ['Documents', 'Files'],
        summary: 'Fazer upload de arquivo ou imagem para o MinIO',
        security: AuthSecurity,
        params: GetDocumentParamsSchema,
        response: {
          201: ProjectFileSchema,
          400: ErrorResponseSchema,
          401: ErrorResponseSchema,
          403: ErrorResponseSchema,
          500: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) => controller.uploadFile(request.params.documentId, request, reply)
  );

  fastify.get(
    '/documents/:documentId/files/:fileId/raw',
    {
      onRequest: [verifyJwt],
      schema: {
        tags: ['Documents', 'Files'],
        summary: 'Obter stream binário do arquivo',
        security: AuthSecurity,
        params: FileParamsSchema,
      },
    },
    async (request, reply) =>
      controller.getFileRaw(request.params.documentId, request.params.fileId, request.user, reply)
  );

  fastify.delete(
    '/documents/:documentId/files/:fileId',
    {
      onRequest: [verifyJwt],
      schema: {
        tags: ['Documents', 'Files'],
        summary: 'Excluir arquivo do projeto',
        security: AuthSecurity,
        params: FileParamsSchema,
        response: {
          200: z.object({ message: z.string() }),
          401: ErrorResponseSchema,
          403: ErrorResponseSchema,
          500: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) =>
      controller.deleteFile(request.params.documentId, request.params.fileId, request.user, reply)
  );

  fastify.post(
    '/documents/:documentId/files/create',
    {
      onRequest: [verifyJwt],
      schema: {
        tags: ['Documents', 'Files'],
        summary: 'Criar novo arquivo de texto no projeto',
        security: AuthSecurity,
        params: GetDocumentParamsSchema,
        body: CreateFileBodySchema,
        response: {
          201: ProjectFileSchema,
          401: ErrorResponseSchema,
          403: ErrorResponseSchema,
          500: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) =>
      controller.createFile(request.params.documentId, request.body, request.user, reply)
  );

  fastify.get(
    '/documents/:documentId/files/:fileId/content',
    {
      onRequest: [verifyJwt],
      schema: {
        tags: ['Documents', 'Files'],
        summary: 'Obter conteúdo textual do arquivo',
        security: AuthSecurity,
        params: FileParamsSchema,
        response: {
          200: z.object({
            id: z.string(),
            path: z.string(),
            content: z.string(),
            version: z.number().int().nonnegative(),
            epoch: z.string().optional(),
          }),
          401: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) =>
      controller.getFileContent(
        request.params.documentId,
        request.params.fileId,
        request.user,
        reply,
        request
      )
  );

  fastify.put(
    '/documents/:documentId/files/:fileId/content',
    {
      onRequest: [verifyJwt],
      schema: {
        tags: ['Documents', 'Files'],
        summary: 'Atualizar conteúdo textual do arquivo',
        security: AuthSecurity,
        params: FileParamsSchema,
        body: UpdateFileContentBodySchema,
        response: {
          200: ProjectFileSchema,
          401: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
          500: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) =>
      controller.updateFileContent(
        request.params.documentId,
        request.params.fileId,
        request.body,
        request.user,
        reply,
        request
      )
  );
};
