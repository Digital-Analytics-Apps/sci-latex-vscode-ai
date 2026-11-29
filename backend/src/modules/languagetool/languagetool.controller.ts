import { FastifyReply } from 'fastify';
import {
  LanguageToolCancelledError,
  LanguageToolService,
  LanguageToolServiceError,
} from './languagetool.service';

export class LanguageToolController {
  constructor(private readonly service: LanguageToolService = new LanguageToolService()) {}

  async check(body: { text: string; language: string }, reply: FastifyReply) {
    const abortController = new AbortController();

    const handleDisconnect = () => {
      if (!reply.raw.writableFinished) {
        abortController.abort();
      }
    };

    reply.raw.on('close', handleDisconnect);

    try {
      const result = await this.service.checkText(body, { signal: abortController.signal });
      if (reply.raw.writableEnded) {
        return;
      }
      return reply.status(200).send(result);
    } catch (err: unknown) {
      if (err instanceof LanguageToolCancelledError || abortController.signal.aborted) {
        return;
      }
      if (err instanceof LanguageToolServiceError) {
        const statusCode =
          err.statusCode === 413 || err.statusCode === 502 || err.statusCode === 503
            ? err.statusCode
            : 502;
        return reply.status(statusCode).send({
          error: 'LANGUAGETOOL_UNAVAILABLE',
          message: err.message,
        });
      }
      const message = err instanceof Error ? err.message : String(err);
      return reply.status(502).send({
        error: 'LANGUAGETOOL_ERROR',
        message,
      });
    } finally {
      reply.raw.off('close', handleDisconnect);
    }
  }
}
