import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ILanguageToolCache,
  LanguageToolCancelledError,
  LanguageToolService,
  LanguageToolServiceError,
} from '../languagetool.service';

describe('LanguageToolService', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('deve encaminhar verificação POST x-www-form-urlencoded e retornar matches reais', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          matches: [
            {
              message: 'Possível erro de digitação',
              offset: 0,
              length: 4,
              rule: {
                id: 'MORFOLOGIK_RULE_PT_BR',
                description: 'Ortografia',
                issueType: 'misspelling',
              },
              replacements: [{ value: 'Teste' }],
            },
          ],
          language: { name: 'Portuguese (Brazil)', code: 'pt-BR' },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );
    vi.stubGlobal('fetch', fetchMock);

    const service = new LanguageToolService('http://languagetool:8010/');
    const result = await service.checkText({ text: 'Tste de texto', language: 'pt-BR' });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://languagetool:8010/v2/check');
    expect(init.method).toBe('POST');
    expect(init.body).toContain('language=pt-BR');
    expect(init.body).toContain('text=Tste+de+texto');
    expect(result.matches).toHaveLength(1);
    expect(result.matches[0]?.replacements[0]?.value).toBe('Teste');
  });

  it('deve deduplicar chamadas concorrentes idênticas (single-flight) e usar cache quando disponível', async () => {
    const store = new Map<string, string>();
    const cache: ILanguageToolCache = {
      async getJson<T>(key: string): Promise<T | null> {
        const raw = store.get(key);
        return raw ? (JSON.parse(raw) as T) : null;
      },
      async setJson(key: string, value: unknown): Promise<void> {
        store.set(key, JSON.stringify(value));
      },
    };

    const fetchMock = vi.fn().mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
      return new Response(JSON.stringify({ matches: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const service = new LanguageToolService('http://languagetool:8010', {
      cache,
      cacheTtlSeconds: 120,
    });

    const [resA, resB] = await Promise.all([
      service.checkText({ text: 'Texto duplicado', language: 'pt-BR' }),
      service.checkText({ text: 'Texto duplicado', language: 'pt-BR' }),
    ]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(resA).toEqual(resB);

    const resCached = await service.checkText({ text: 'Texto duplicado', language: 'pt-BR' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(resCached).toEqual(resA);
  });

  it('deve propagar cancelamento ao upstream quando o último cliente aborta', async () => {
    let upstreamSignal: AbortSignal | undefined;
    const fetchMock = vi.fn().mockImplementation((_url: string, init?: RequestInit) => {
      upstreamSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => {
            reject(new DOMException('Aborted', 'AbortError'));
          },
          { once: true }
        );
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const service = new LanguageToolService('http://languagetool:8010');
    const controller = new AbortController();

    const pending = service.checkText(
      { text: 'Texto em digitação', language: 'pt-BR' },
      { signal: controller.signal }
    );

    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(upstreamSignal?.aborted).toBe(false);

    controller.abort();

    await expect(pending).rejects.toBeInstanceOf(LanguageToolCancelledError);
    expect(upstreamSignal?.aborted).toBe(true);
  });

  it('deve rejeitar textos acima do limite máximo com HTTP 413', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const service = new LanguageToolService('http://languagetool:8010', {
      maxTextChars: 10,
    });

    await expect(
      service.checkText({ text: 'Texto longo demais', language: 'pt-BR' })
    ).rejects.toMatchObject({
      name: 'LanguageToolServiceError',
      statusCode: 413,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('deve falhar explicitamente com HTTP 503 quando o serviço LanguageTool estiver inacessível (sem fallback silencioso)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED')));

    const service = new LanguageToolService('http://languagetool:8010');

    await expect(service.checkText({ text: 'Olá', language: 'pt-BR' })).rejects.toMatchObject({
      name: 'LanguageToolServiceError',
      statusCode: 503,
    });
  });

  it('deve falhar explicitamente com HTTP 502 quando LanguageTool responder com erro HTTP ou payload inválido', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response('Internal Error', { status: 500 }))
    );

    const service = new LanguageToolService('http://languagetool:8010');

    await expect(service.checkText({ text: 'Hello', language: 'en-US' })).rejects.toBeInstanceOf(
      LanguageToolServiceError
    );

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ unexpected: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      )
    );

    await expect(service.checkText({ text: 'Hello', language: 'en-US' })).rejects.toMatchObject({
      statusCode: 502,
    });
  });
});
