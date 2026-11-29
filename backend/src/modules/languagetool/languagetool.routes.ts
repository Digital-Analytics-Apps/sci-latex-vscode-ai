import { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { env } from '../../config/env';
import { verifyJwt } from '../../middlewares/auth.middleware';
import { LanguageToolController } from './languagetool.controller';

const CheckBodySchema = z.object({
  text: z.string().min(1).max(env.LANGUAGETOOL_MAX_TEXT_CHARS),
  language: z.enum(['pt-BR', 'en-US']).default('pt-BR'),
});

const MatchSchema = z.object({
  message: z.string(),
  shortMessage: z.string().optional(),
  offset: z.number(),
  length: z.number(),
  rule: z.object({
    id: z.string(),
    description: z.string(),
    issueType: z.string().optional(),
    category: z
      .object({
        id: z.string().optional(),
        name: z.string().optional(),
      })
      .optional(),
  }),
  replacements: z.array(z.object({ value: z.string() })),
});

const ErrorSchema = z.object({
  error: z.string(),
  message: z.string(),
});

export const languageToolRoutes: FastifyPluginAsyncZod = async (fastify) => {
  const controller = new LanguageToolController();

  fastify.post(
    '/languagetool/check',
    {
      onRequest: [verifyJwt],
      schema: {
        tags: ['LanguageTool'],
        summary: 'Executa verificação ortográfica e gramatical via serviço LanguageTool',
        security: [{ bearerAuth: [] }],
        body: CheckBodySchema,
        response: {
          200: z.object({
            matches: z.array(MatchSchema),
            language: z
              .object({
                name: z.string(),
                code: z.string(),
              })
              .optional(),
          }),
          413: ErrorSchema,
          502: ErrorSchema,
          503: ErrorSchema,
        },
      },
    },
    async (request, reply) => controller.check(request.body, reply)
  );
};
