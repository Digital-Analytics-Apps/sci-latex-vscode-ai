import { createHash } from 'crypto';
import { env } from '../../config/env';
import { redisService } from '../../infra/redis/redis.service';

export interface LanguageToolCheckInput {
  text: string;
  language: string;
}

export interface LanguageToolCheckOptions {
  signal?: AbortSignal;
}

export interface LanguageToolMatchDto {
  message: string;
  shortMessage?: string;
  offset: number;
  length: number;
  rule: {
    id: string;
    description: string;
    issueType?: string;
    category?: {
      id?: string;
      name?: string;
    };
  };
  replacements: Array<{ value: string }>;
}

export interface LanguageToolCheckResponse {
  matches: LanguageToolMatchDto[];
  language?: {
    name: string;
    code: string;
  };
}

export interface ILanguageToolCache {
  getJson<T>(key: string): Promise<T | null>;
  setJson(key: string, value: unknown, ttlSeconds: number): Promise<void>;
}

export interface LanguageToolServiceConfig {
  cache?: ILanguageToolCache;
  timeoutMs?: number;
  cacheTtlSeconds?: number;
  maxTextChars?: number;
}

export class LanguageToolServiceError extends Error {
  constructor(
    message: string,
    readonly statusCode: number = 502
  ) {
    super(message);
    this.name = 'LanguageToolServiceError';
  }
}

export class LanguageToolCancelledError extends Error {
  constructor(message = 'Requisição de verificação LanguageTool cancelada pelo cliente.') {
    super(message);
    this.name = 'LanguageToolCancelledError';
  }
}

interface InFlightCheckEntry {
  promise: Promise<LanguageToolCheckResponse>;
  controller: AbortController;
  waiters: number;
}

export class LanguageToolService {
  private readonly cache: ILanguageToolCache | null;
  private readonly timeoutMs: number;
  private readonly cacheTtlSeconds: number;
  private readonly maxTextChars: number;
  private readonly inFlight = new Map<string, InFlightCheckEntry>();

  constructor(
    private readonly baseUrl: string = env.LANGUAGETOOL_URL,
    config: LanguageToolServiceConfig = {}
  ) {
    this.cache = config.cache ?? redisService;
    this.timeoutMs = config.timeoutMs ?? env.LANGUAGETOOL_TIMEOUT_MS;
    this.cacheTtlSeconds = config.cacheTtlSeconds ?? env.LANGUAGETOOL_CACHE_TTL_SECONDS;
    this.maxTextChars = config.maxTextChars ?? env.LANGUAGETOOL_MAX_TEXT_CHARS;
  }

  private buildCacheKey(language: string, text: string): string {
    const hash = createHash('sha256').update(`${language}\0${text}`).digest('hex');
    return `lt:v2:${hash}`;
  }

  async checkText(
    input: LanguageToolCheckInput,
    options: LanguageToolCheckOptions = {}
  ): Promise<LanguageToolCheckResponse> {
    if (options.signal?.aborted) {
      throw new LanguageToolCancelledError();
    }

    if (input.text.length > this.maxTextChars) {
      throw new LanguageToolServiceError(
        `Texto excede o limite máximo permitido para verificação (${input.text.length} > ${this.maxTextChars} caracteres).`,
        413
      );
    }

    const cacheKey = this.buildCacheKey(input.language, input.text);
    const cached = await this.cache?.getJson<LanguageToolCheckResponse>(cacheKey);
    if (cached && Array.isArray(cached.matches)) {
      return cached;
    }

    let entry = this.inFlight.get(cacheKey);
    if (!entry) {
      const controller = new AbortController();
      const promise = this.executeUpstreamCheck(input, cacheKey, controller.signal).finally(() => {
        if (this.inFlight.get(cacheKey)?.promise === promise) {
          this.inFlight.delete(cacheKey);
        }
      });
      entry = { promise, controller, waiters: 0 };
      this.inFlight.set(cacheKey, entry);
    }

    return this.awaitWithCancellation(entry, cacheKey, options.signal);
  }

  private async awaitWithCancellation(
    entry: InFlightCheckEntry,
    cacheKey: string,
    callerSignal?: AbortSignal
  ): Promise<LanguageToolCheckResponse> {
    entry.waiters += 1;
    let released = false;

    const releaseWaiter = (abortIfLast: boolean) => {
      if (released) return;
      released = true;
      entry.waiters = Math.max(0, entry.waiters - 1);
      if (abortIfLast && entry.waiters === 0) {
        if (this.inFlight.get(cacheKey) === entry) {
          this.inFlight.delete(cacheKey);
        }
        entry.controller.abort(new LanguageToolCancelledError());
      }
    };

    try {
      if (!callerSignal) {
        return await entry.promise;
      }

      return await new Promise<LanguageToolCheckResponse>((resolve, reject) => {
        const onAbort = () => {
          callerSignal.removeEventListener('abort', onAbort);
          releaseWaiter(true);
          reject(new LanguageToolCancelledError());
        };

        if (callerSignal.aborted) {
          onAbort();
          return;
        }

        callerSignal.addEventListener('abort', onAbort, { once: true });

        entry.promise.then(
          (result) => {
            callerSignal.removeEventListener('abort', onAbort);
            resolve(result);
          },
          (err: unknown) => {
            callerSignal.removeEventListener('abort', onAbort);
            reject(err);
          }
        );
      });
    } finally {
      releaseWaiter(false);
    }
  }

  private async executeUpstreamCheck(
    input: LanguageToolCheckInput,
    cacheKey: string,
    sharedSignal: AbortSignal
  ): Promise<LanguageToolCheckResponse> {
    const endpoint = `${this.baseUrl.replace(/\/+$/, '')}/v2/check`;
    const params = new URLSearchParams({
      text: input.text,
      language: input.language,
      enabledOnly: 'false',
    });

    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    const requestSignal = AbortSignal.any([sharedSignal, timeoutSignal]);

    let response: Response;
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: params.toString(),
        signal: requestSignal,
      });
    } catch (err: unknown) {
      if (sharedSignal.aborted) {
        throw new LanguageToolCancelledError();
      }
      const reason = err instanceof Error ? err.message : String(err);
      throw new LanguageToolServiceError(
        `Serviço LanguageTool indisponível em ${endpoint}: ${reason}`,
        503
      );
    }

    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new LanguageToolServiceError(
        `LanguageTool retornou erro HTTP ${response.status}: ${detail.slice(0, 200)}`,
        502
      );
    }

    const payload = (await response.json()) as {
      matches?: LanguageToolMatchDto[];
      language?: { name: string; code: string };
    };

    if (!Array.isArray(payload.matches)) {
      throw new LanguageToolServiceError(
        'Resposta inválida do serviço LanguageTool: campo "matches" ausente.',
        502
      );
    }

    const normalized: LanguageToolCheckResponse = {
      matches: payload.matches,
      language: payload.language,
    };

    if (this.cache && this.cacheTtlSeconds > 0) {
      await this.cache.setJson(cacheKey, normalized, this.cacheTtlSeconds);
    }

    return normalized;
  }
}
