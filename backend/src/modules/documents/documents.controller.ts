import { FastifyReply, FastifyRequest } from 'fastify';
import { POD_ID, redisService, RedisService } from '../../infra/redis/redis.service';
import { UserPayload } from '../../middlewares/auth.middleware';
import { CompileDocumentOptions, FlushDocumentBody } from './documents.schema';
import { defaultDocumentsService, DocumentsService } from './documents.service';

export class DocumentsController {
  constructor(
    private readonly service: DocumentsService = defaultDocumentsService,
    private readonly redis: RedisService = redisService
  ) {}

  private async relayToOwnerIfRemote(
    documentId: string,
    request: FastifyRequest | undefined,
    reply: FastifyReply
  ): Promise<boolean> {
    if (!request || request.headers['x-scia-relayed-from'] || !this.redis.isReady) {
      return false;
    }

    const lease = await this.redis.getDocumentLease(documentId);
    if (!lease.owner || lease.owner === POD_ID || !lease.internalUrl) {
      return false;
    }

    try {
      const headers: Record<string, string> = {
        'x-scia-relayed-from': POD_ID,
      };
      if (request.headers.authorization) {
        headers.authorization = request.headers.authorization;
      }
      if (request.headers.cookie) {
        headers.cookie = request.headers.cookie;
      }

      let body: string | undefined;
      if (request.method !== 'GET' && request.method !== 'HEAD' && request.body !== undefined) {
        body = JSON.stringify(request.body);
        headers['content-type'] = 'application/json';
      }

      const upstream = await fetch(`${lease.internalUrl}${request.url}`, {
        method: request.method,
        headers,
        body,
        signal: AbortSignal.timeout(30000),
      });

      const contentType = upstream.headers.get('content-type');
      const contentDisposition = upstream.headers.get('content-disposition');
      if (contentType) reply.header('content-type', contentType);
      if (contentDisposition) reply.header('content-disposition', contentDisposition);

      const buf = Buffer.from(await upstream.arrayBuffer());
      await reply.status(upstream.status).send(buf);
      return true;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(
        `[Documents REST Relay] Falha ao encaminhar ${request.method} ${request.url} para Pod Dono ${lease.owner}:`,
        msg
      );
      return false;
    }
  }

  private async ensureAccess(
    user: UserPayload | undefined,
    documentId: string,
    reply: FastifyReply,
    requireWrite = false
  ): Promise<boolean> {
    if (!user) {
      await reply.status(401).send({ error: 'Não autenticado' });
      return false;
    }

    const access = await this.service.checkDocumentAccess(user.sub, user.role, documentId);
    if (!access.exists) {
      await reply.status(404).send({ error: `Documento ${documentId} não encontrado` });
      return false;
    }
    if (!access.allowed) {
      await reply.status(403).send({ error: 'Sem permissão para acessar este documento' });
      return false;
    }
    if (requireWrite && access.isReadOnly) {
      await reply.status(403).send({ error: 'Permissão somente leitura para este documento' });
      return false;
    }
    return true;
  }

  async list(request: FastifyRequest, reply: FastifyReply) {
    if (!request.user) {
      return reply.status(401).send({ error: 'Não autenticado' });
    }
    const docs = await this.service.listDocuments();
    return reply.status(200).send(docs);
  }

  async getById(
    documentId: string,
    user: UserPayload | undefined,
    reply: FastifyReply,
    request?: FastifyRequest
  ) {
    if (!(await this.ensureAccess(user, documentId, reply))) return;
    if (await this.relayToOwnerIfRemote(documentId, request, reply)) return;
    try {
      const doc = await this.service.getDocument(documentId);
      return reply.status(200).send(doc);
    } catch (err: unknown) {
      const error = err instanceof Error ? err.message : String(err);
      return reply.status(404).send({ error });
    }
  }

  async issueWsTicket(documentId: string, request: FastifyRequest, reply: FastifyReply) {
    if (!(await this.ensureAccess(request.user, documentId, reply))) return;
    const user = request.user!;
    const ticket = request.server.jwt.sign(
      {
        sub: user.sub,
        email: user.email,
        name: user.name,
        role: user.role,
        purpose: 'ws-ticket',
        documentId,
      },
      { expiresIn: '60s' }
    );
    return reply.status(200).send({ ticket, expiresInSeconds: 60 });
  }

  async create(
    body: { title: string; templateId?: string; initialContent?: string },
    reply: FastifyReply
  ) {
    const doc = await this.service.createDocument(body.title, body.templateId, body.initialContent);
    return reply.status(201).send(doc);
  }

  async createFromZip(request: FastifyRequest, reply: FastifyReply) {
    const data = await request.file();
    if (!data) {
      return reply
        .status(400)
        .send({ error: 'Nenhum arquivo ZIP enviado no formulário multipart' });
    }

    const isZip =
      data.filename.toLowerCase().endsWith('.zip') ||
      data.mimetype === 'application/zip' ||
      data.mimetype === 'application/x-zip-compressed';

    if (!isZip) {
      return reply.status(400).send({ error: 'O arquivo enviado deve ter a extensão .zip' });
    }

    const buffer = await data.toBuffer();
    const fields = data.fields as Record<string, { value?: string } | undefined>;
    const userTitle = fields.title?.value;

    try {
      const doc = await this.service.createDocumentFromZip(buffer, userTitle);
      return reply.status(201).send(doc);
    } catch (err: unknown) {
      const error = err instanceof Error ? err.message : String(err);
      return reply.status(400).send({ error });
    }
  }

  async getHistory(documentId: string, user: UserPayload | undefined, reply: FastifyReply) {
    if (!(await this.ensureAccess(user, documentId, reply))) return;
    const history = await this.service.getHistory(documentId);
    return reply.status(200).send(history);
  }

  async flush(
    documentId: string,
    user: UserPayload | undefined,
    body: FlushDocumentBody | undefined,
    reply: FastifyReply,
    request?: FastifyRequest
  ) {
    if (!(await this.ensureAccess(user, documentId, reply, true))) return;
    if (await this.relayToOwnerIfRemote(documentId, request, reply)) return;
    const savedBy = user?.name || user?.email || 'Autor';
    const snapshot = await this.service.flushCheckpoint(documentId, {
      forceSnapshot: true,
      label: body?.label,
      savedBy,
    });
    return reply.status(200).send({
      message: snapshot ? 'Snapshot persistido com sucesso' : 'Documento não encontrado',
      snapshot,
    });
  }

  async compile(
    documentId: string,
    user: UserPayload | undefined,
    options: Partial<CompileDocumentOptions> | undefined,
    reply: FastifyReply,
    request?: FastifyRequest
  ) {
    if (!(await this.ensureAccess(user, documentId, reply))) return;
    if (await this.relayToOwnerIfRemote(documentId, request, reply)) return;
    try {
      const pdfBuffer = await this.service.compileDocument(documentId, options);
      return reply
        .header('Content-Type', 'application/pdf')
        .header('Content-Disposition', `inline; filename="${documentId}.pdf"`)
        .header('Content-Length', pdfBuffer.length)
        .send(pdfBuffer);
    } catch (err: unknown) {
      const error = err instanceof Error ? err.message : String(err);
      return reply.status(422).send({ error });
    }
  }

  async listFiles(
    documentId: string,
    user: UserPayload | undefined,
    reply: FastifyReply,
    request?: FastifyRequest
  ) {
    if (!(await this.ensureAccess(user, documentId, reply))) return;
    if (await this.relayToOwnerIfRemote(documentId, request, reply)) return;
    const files = await this.service.listProjectFiles(documentId);
    return reply.status(200).send(files);
  }

  async uploadFile(documentId: string, request: FastifyRequest, reply: FastifyReply) {
    if (!(await this.ensureAccess(request.user, documentId, reply, true))) return;
    const data = await request.file();
    if (!data) {
      return reply.status(400).send({ error: 'Nenhum arquivo enviado no formulário multipart' });
    }

    const buffer = await data.toBuffer();
    const customPath = (data.fields as Record<string, { value?: string }>).path?.value;
    const filePath = customPath || data.filename;

    try {
      const projectFile = await this.service.uploadProjectFile(
        documentId,
        filePath,
        buffer,
        data.mimetype
      );
      return reply.status(201).send(projectFile);
    } catch (err: unknown) {
      const error = err instanceof Error ? err.message : String(err);
      return reply.status(500).send({ error: `Erro no upload: ${error}` });
    }
  }

  async getFileRaw(
    documentId: string,
    fileId: string,
    user: UserPayload | undefined,
    reply: FastifyReply
  ) {
    if (!(await this.ensureAccess(user, documentId, reply))) return;
    try {
      const { buffer, mimeType, path } = await this.service.getProjectFileRaw(fileId, documentId);
      const filename = path.split('/').pop() || 'file';
      return reply
        .header('Content-Type', mimeType)
        .header('Content-Disposition', `inline; filename="${filename}"`)
        .send(buffer);
    } catch (err: unknown) {
      const error = err instanceof Error ? err.message : String(err);
      return reply.status(404).send({ error });
    }
  }

  async deleteFile(
    documentId: string,
    fileId: string,
    user: UserPayload | undefined,
    reply: FastifyReply
  ) {
    if (!(await this.ensureAccess(user, documentId, reply, true))) return;
    try {
      await this.service.deleteProjectFile(fileId, documentId);
      return reply.status(200).send({ message: 'Arquivo excluído com sucesso' });
    } catch (err: unknown) {
      const error = err instanceof Error ? err.message : String(err);
      return reply.status(500).send({ error });
    }
  }

  async createFile(
    documentId: string,
    body: { path: string; content: string },
    user: UserPayload | undefined,
    reply: FastifyReply
  ) {
    if (!(await this.ensureAccess(user, documentId, reply, true))) return;
    try {
      const file = await this.service.createProjectTextFile(documentId, body.path, body.content);
      return reply.status(201).send(file);
    } catch (err: unknown) {
      const error = err instanceof Error ? err.message : String(err);
      return reply.status(500).send({ error });
    }
  }

  async getFileContent(
    documentId: string,
    fileId: string,
    user: UserPayload | undefined,
    reply: FastifyReply,
    request?: FastifyRequest
  ) {
    if (!(await this.ensureAccess(user, documentId, reply))) return;
    if (await this.relayToOwnerIfRemote(documentId, request, reply)) return;
    const file = await this.service.getProjectTextFileContent(documentId, fileId);
    if (!file) {
      return reply.status(404).send({ error: 'Arquivo não encontrado' });
    }
    return reply.status(200).send(file);
  }

  async updateFileContent(
    documentId: string,
    fileId: string,
    body: { content: string },
    user: UserPayload | undefined,
    reply: FastifyReply,
    request?: FastifyRequest
  ) {
    if (!(await this.ensureAccess(user, documentId, reply, true))) return;
    if (await this.relayToOwnerIfRemote(documentId, request, reply)) return;
    try {
      const file = await this.service.updateProjectFileContent(fileId, body.content, documentId);
      return reply.status(200).send(file);
    } catch (err: unknown) {
      const error = err instanceof Error ? err.message : String(err);
      const status = error.includes('não encontrado') ? 404 : 500;
      return reply.status(status).send({ error });
    }
  }
}
