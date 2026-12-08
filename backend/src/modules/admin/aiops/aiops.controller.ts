import { FastifyReply, FastifyRequest } from 'fastify';
import { env } from '../../../config/env';
import { ActionAuditService } from './action-audit.service';
import {
  AiopsActionExecutionRequest,
  AiopsAlertWebhookRequest,
  AiopsChatHistoryQuery,
  AiopsChatSendRequest,
  AiopsIncidentListQuery,
  AiopsSentinelLedgerQuery,
  AiopsSimulateAlertRequest,
} from './aiops.schemas';
import { AiopsSentinelService } from './aiops-sentinel.service';
import { AiopsService } from './aiops.service';

export class AiopsController {
  constructor(
    private readonly service: AiopsService = new AiopsService(),
    private readonly auditService: ActionAuditService = new ActionAuditService(),
    private readonly sentinelService: AiopsSentinelService = new AiopsSentinelService()
  ) {}

  async listIncidents(
    request: FastifyRequest<{ Querystring: AiopsIncidentListQuery }>,
    reply: FastifyReply
  ) {
    const data = await this.service.listIncidents(request.query);
    return reply.status(200).send(data);
  }

  async getIncident(request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) {
    const data = await this.service.getIncidentById(request.params.id);
    return reply.status(200).send(data);
  }

  async runDiagnosis(request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) {
    const data = await this.service.runRcaDiagnosis(request.params.id);
    return reply.status(200).send(data);
  }

  async getChatHistory(
    request: FastifyRequest<{ Querystring: AiopsChatHistoryQuery }>,
    reply: FastifyReply
  ) {
    const data = await this.service.getChatHistory(request.query);
    return reply.status(200).send(data);
  }

  async chat(request: FastifyRequest<{ Body: AiopsChatSendRequest }>, reply: FastifyReply) {
    const userId = request.user?.sub ?? 'admin-user';
    const userEmail = request.user?.email ?? 'admin@scia.system';
    const m2mToken = this.issueServiceM2mToken(request, userId, userEmail);

    const data = await this.service.chatWithAgent(userId, request.body, m2mToken);
    return reply.status(200).send(data);
  }

  async executeAction(
    request: FastifyRequest<{ Body: AiopsActionExecutionRequest }>,
    reply: FastifyReply
  ) {
    const userId = request.user?.sub ?? 'admin-user';
    const userEmail = request.user?.email ?? 'admin@scia.system';
    const userIp = request.ip || '127.0.0.1';

    const data = await this.auditService.executeRemediationAction(
      userId,
      userEmail,
      userIp,
      request.body
    );

    return reply.status(200).send(data);
  }

  async ingestAlertWebhook(
    request: FastifyRequest<{
      Body: AiopsAlertWebhookRequest;
      Headers: { 'x-internal-service-key'?: string };
    }>,
    reply: FastifyReply
  ) {
    const internalKey = request.headers['x-internal-service-key'];
    if (!internalKey || internalKey !== env.INTERNAL_SERVICE_KEY) {
      return reply.status(401).send({
        accepted: false,
        outcome: 'DUPLICATE_IGNORED' as const,
      });
    }

    const result = await this.sentinelService.ingestAlertWebhook(request.body);
    return reply.status(result.accepted ? 202 : 200).send(result);
  }

  async simulateAlert(
    request: FastifyRequest<{ Body: AiopsSimulateAlertRequest }>,
    reply: FastifyReply
  ) {
    const result = await this.sentinelService.simulateAlert(request.body.preset);
    return reply.status(result.accepted ? 202 : 200).send(result);
  }

  async getSentinelStatus(_request: FastifyRequest, reply: FastifyReply) {
    const status = await this.sentinelService.getSentinelStatus();
    return reply.status(200).send(status);
  }

  async getSentinelLedger(
    request: FastifyRequest<{ Querystring: AiopsSentinelLedgerQuery }>,
    reply: FastifyReply
  ) {
    const ledger = await this.sentinelService.getSentinelLedger(request.query.limit);
    return reply.status(200).send(ledger);
  }

  async triggerSentinelTick(request: FastifyRequest, reply: FastifyReply) {
    const userId = request.user?.sub ?? 'sentinel-system';
    const userEmail = request.user?.email ?? 'sentinel@scia.system';
    const m2mToken = this.issueServiceM2mToken(request, userId, userEmail);

    const result = await this.sentinelService.runSentinelTick(m2mToken);
    return reply.status(200).send(result);
  }

  async streamSentinelTick(request: FastifyRequest, reply: FastifyReply) {
    const userId = request.user?.sub ?? 'sentinel-system';
    const userEmail = request.user?.email ?? 'sentinel@scia.system';
    const m2mToken = this.issueServiceM2mToken(request, userId, userEmail);
    const origin = request.headers.origin ?? '*';

    reply.raw.setHeader('Content-Type', 'text/event-stream');
    reply.raw.setHeader('Cache-Control', 'no-cache');
    reply.raw.setHeader('Connection', 'keep-alive');
    reply.raw.setHeader('Access-Control-Allow-Origin', origin);
    reply.raw.setHeader('Access-Control-Allow-Credentials', 'true');
    reply.raw.flushHeaders();

    try {
      const result = await this.sentinelService.runSentinelTick(
        m2mToken,
        new Date(),
        (stepEvent) => {
          reply.raw.write(`event: STEP\ndata: ${JSON.stringify(stepEvent)}\n\n`);
        }
      );

      reply.raw.write(`event: RESULT\ndata: ${JSON.stringify(result)}\n\n`);
      reply.raw.write(`event: DONE\ndata: {}\n\n`);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Erro interno no ciclo Always-On.';
      reply.raw.write(`event: ERROR\ndata: ${JSON.stringify({ error: msg })}\n\n`);
    } finally {
      reply.raw.end();
    }
  }

  async streamChat(request: FastifyRequest<{ Body: AiopsChatSendRequest }>, reply: FastifyReply) {
    const userId = request.user?.sub ?? 'admin-user';
    const userEmail = request.user?.email ?? 'admin@scia.system';
    const m2mToken = this.issueServiceM2mToken(request, userId, userEmail);

    reply.raw.setHeader('Content-Type', 'text/event-stream');
    reply.raw.setHeader('Cache-Control', 'no-cache');
    reply.raw.setHeader('Connection', 'keep-alive');
    reply.raw.setHeader('Access-Control-Allow-Origin', '*');
    reply.raw.flushHeaders();

    try {
      reply.raw.write(
        `event: THINKING\ndata: ${JSON.stringify({ status: 'Consultando Time de Especialistas MCP...' })}\n\n`
      );

      const result = await this.service.chatWithAgent(userId, request.body, m2mToken);

      reply.raw.write(`event: MESSAGE\ndata: ${JSON.stringify(result)}\n\n`);
      reply.raw.write(`event: DONE\ndata: {}\n\n`);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Erro interno no AIOps Copilot.';
      reply.raw.write(`event: ERROR\ndata: ${JSON.stringify({ error: msg })}\n\n`);
    } finally {
      reply.raw.end();
    }
  }

  private issueServiceM2mToken(request: FastifyRequest, userId: string, userEmail: string): string {
    return request.server.jwt.sign(
      {
        sub: 'service:aiops',
        email: userEmail,
        name: 'AIOps Service',
        role: 'ADMIN',
        type: 'SERVICE',
        scopes: ['aiops:chat', 'observability:read'],
        actor: {
          userId,
          email: userEmail,
        },
      },
      { expiresIn: '15m' }
    );
  }
}
