import { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { verifyJwt } from '../../../middlewares/auth.middleware';
import { requireAdmin } from '../../../middlewares/rbac.middleware';
import { AiopsController } from './aiops.controller';
import {
  AiopsActionExecutionRequestSchema,
  AiopsActionExecutionResponseSchema,
  AiopsAlertWebhookRequestSchema,
  AiopsAlertWebhookResponseSchema,
  AiopsChatHistoryQuerySchema,
  AiopsChatHistoryResponseSchema,
  AiopsChatSendRequestSchema,
  AiopsIncidentDetailResponseSchema,
  AiopsIncidentListQuerySchema,
  AiopsIncidentListResponseSchema,
  AiopsRcaReportResponseSchema,
  AiopsSentinelLedgerQuerySchema,
  AiopsSentinelLedgerResponseSchema,
  AiopsSentinelStatusResponseSchema,
  AiopsSentinelTickResponseSchema,
  AiopsSimulateAlertRequestSchema,
} from './aiops.schemas';

export const aiopsRoutes: FastifyPluginAsyncZod = async (app) => {
  const controller = new AiopsController();

  // Rota M2M Interna (Alertmanager / GlitchTip -> Event Inbox Always-On — ADR-020):
  // Autenticada por X-Internal-Service-Key na rede interna do cluster
  app.post(
    '/alerts/webhook',
    {
      schema: {
        tags: ['AIOps Copilot'],
        summary: 'Receber webhook de alerta externo para a Event Inbox Always-On',
        description:
          'Ingere alertas do Prometheus Alertmanager ou GlitchTip aplicando deduplicação idempotente e cooldown de 15 minutos.',
        headers: z.object({
          'x-internal-service-key': z.string().optional(),
        }),
        body: AiopsAlertWebhookRequestSchema,
        response: {
          200: AiopsAlertWebhookResponseSchema,
          202: AiopsAlertWebhookResponseSchema,
          401: AiopsAlertWebhookResponseSchema,
        },
      },
    },
    controller.ingestAlertWebhook.bind(controller)
  );

  // Sub-escopo protegido estritamente para administradores autenticados (Role.ADMIN)
  await app.register(async (adminApp) => {
    const typedAdminApp = adminApp.withTypeProvider();
    adminApp.addHook('onRequest', verifyJwt);
    adminApp.addHook('onRequest', requireAdmin);

    typedAdminApp.get(
      '/incidents',
      {
        schema: {
          tags: ['AIOps Copilot'],
          summary: 'Listar incidentes de observabilidade',
          description:
            'Retorna a lista paginada de incidentes com filtro por severidade, status, fonte e busca textual.',
          security: [{ bearerAuth: [] }],
          querystring: AiopsIncidentListQuerySchema,
          response: {
            200: AiopsIncidentListResponseSchema,
          },
        },
      },
      controller.listIncidents.bind(controller)
    );

    typedAdminApp.get(
      '/incidents/:id',
      {
        schema: {
          tags: ['AIOps Copilot'],
          summary: 'Obter dossiê completo, RCA e linha do tempo ACID de um incidente',
          description:
            'Retorna o incidente, laudos de Causa-Raiz, eventos da Inbox, Timers e ações auditadas.',
          security: [{ bearerAuth: [] }],
          params: z.object({
            id: z.string().uuid(),
          }),
          response: {
            200: AiopsIncidentDetailResponseSchema,
          },
        },
      },
      controller.getIncident.bind(controller)
    );

    typedAdminApp.post(
      '/incidents/:id/diagnose',
      {
        schema: {
          tags: ['AIOps Copilot'],
          summary: 'Disparar diagnóstico de Causa-Raiz com MCP',
          description:
            'Executa consultas ativas no K8s, Prometheus, Loki e GlitchTip e gera o laudo de RCA categorizado.',
          security: [{ bearerAuth: [] }],
          params: z.object({
            id: z.string().uuid(),
          }),
          response: {
            200: AiopsRcaReportResponseSchema,
          },
        },
      },
      controller.runDiagnosis.bind(controller)
    );

    typedAdminApp.get(
      '/chat/messages',
      {
        schema: {
          tags: ['AIOps Copilot'],
          summary: 'Obter histórico de mensagens do chat',
          description: 'Retorna as mensagens persistidas da conversa com o agente de AIOps.',
          security: [{ bearerAuth: [] }],
          querystring: AiopsChatHistoryQuerySchema,
          response: {
            200: AiopsChatHistoryResponseSchema,
          },
        },
      },
      controller.getChatHistory.bind(controller)
    );

    typedAdminApp.post(
      '/chat',
      {
        schema: {
          tags: ['AIOps Copilot'],
          summary: 'Conversar com o Comandante do Time SRE',
          description:
            'Permite ao administrador tirar dúvidas operacionais e obter laudos técnicos.',
          security: [{ bearerAuth: [] }],
          body: AiopsChatSendRequestSchema,
        },
      },
      controller.chat.bind(controller)
    );

    typedAdminApp.post(
      '/chat/stream',
      {
        schema: {
          tags: ['AIOps Copilot'],
          summary: 'Streaming SSE da conversa com o Agente de AIOps',
          description: 'Canal Server-Sent Events com streaming de pensamento e resposta.',
          security: [{ bearerAuth: [] }],
          body: AiopsChatSendRequestSchema,
        },
      },
      controller.streamChat.bind(controller)
    );

    typedAdminApp.post(
      '/actions/execute',
      {
        schema: {
          tags: ['AIOps Copilot'],
          summary: 'Aprovar e executar ação de remediação (agenda validação pós-mitigação de 10m)',
          description:
            'Executa a ação confirmada pelo administrador humano e agenda Timer Durável para validar a cura.',
          security: [{ bearerAuth: [] }],
          body: AiopsActionExecutionRequestSchema,
          response: {
            200: AiopsActionExecutionResponseSchema,
          },
        },
      },
      controller.executeAction.bind(controller)
    );

    typedAdminApp.get(
      '/sentinel/status',
      {
        schema: {
          tags: ['AIOps Copilot'],
          summary: 'Obter métricas das 4 gavetas do motor Always-On (Inbox, Timers e Outbox)',
          security: [{ bearerAuth: [] }],
          response: {
            200: AiopsSentinelStatusResponseSchema,
          },
        },
      },
      controller.getSentinelStatus.bind(controller)
    );

    typedAdminApp.get(
      '/sentinel/ledger',
      {
        schema: {
          tags: ['AIOps Copilot'],
          summary: 'Consultar o log bruto das gavetas ACID (Inbox, Timers, Outbox e Escudos)',
          security: [{ bearerAuth: [] }],
          querystring: AiopsSentinelLedgerQuerySchema,
          response: {
            200: AiopsSentinelLedgerResponseSchema,
          },
        },
      },
      controller.getSentinelLedger.bind(controller)
    );

    typedAdminApp.post(
      '/sentinel/simulate',
      {
        schema: {
          tags: ['AIOps Copilot'],
          summary: 'Injetar alerta simulado na Event Inbox Always-On pelo painel Admin',
          security: [{ bearerAuth: [] }],
          body: AiopsSimulateAlertRequestSchema,
          response: {
            200: AiopsAlertWebhookResponseSchema,
            202: AiopsAlertWebhookResponseSchema,
          },
        },
      },
      controller.simulateAlert.bind(controller)
    );

    typedAdminApp.post(
      '/sentinel/tick',
      {
        schema: {
          tags: ['AIOps Copilot'],
          summary: 'Disparar um ciclo imediato do Sentinela Always-On',
          security: [{ bearerAuth: [] }],
          response: {
            200: AiopsSentinelTickResponseSchema,
          },
        },
      },
      controller.triggerSentinelTick.bind(controller)
    );

    typedAdminApp.post(
      '/sentinel/tick/stream',
      {
        schema: {
          tags: ['AIOps Copilot'],
          summary: 'Streaming SSE em tempo real das etapas do ciclo Always-On e do Time SRE',
          security: [{ bearerAuth: [] }],
        },
      },
      controller.streamSentinelTick.bind(controller)
    );
  });
};
