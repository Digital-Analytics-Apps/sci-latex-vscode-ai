import Redis from 'ioredis';
import { env } from '../../config/env';

export const POD_ID =
  process.env.POD_NAME ||
  process.env.HOSTNAME ||
  `pod-${Math.random().toString(36).substring(2, 9)}`;

export const POD_INTERNAL_URL = process.env.POD_IP
  ? `http://${process.env.POD_IP}:${env.PORT}`
  : undefined;

export interface DocumentLeaseResult {
  acquired: boolean;
  ownerId: string;
  generation: number;
  ownerInternalUrl?: string;
}

const RENEW_LEASE_LUA = `
if redis.call('get', KEYS[1]) == ARGV[1] then
  redis.call('expire', KEYS[1], tonumber(ARGV[2]))
  redis.call('expire', KEYS[2], tonumber(ARGV[2]) * 4)
  if redis.call('exists', KEYS[3]) == 1 then
    redis.call('expire', KEYS[3], tonumber(ARGV[2]))
  end
  return 1
end
return 0
`;

const RELEASE_LEASE_LUA = `
if redis.call('get', KEYS[1]) == ARGV[1] then
  redis.call('del', KEYS[1], KEYS[2], KEYS[3])
  return 1
end
return 0
`;

export class RedisService {
  private client: Redis | null = null;
  private isConnected = false;

  constructor() {
    if (env.NODE_ENV !== 'test') {
      try {
        this.client = new Redis(env.REDIS_URL, {
          maxRetriesPerRequest: 3,
          retryStrategy(times) {
            return Math.min(times * 100, 3000);
          },
          lazyConnect: true,
        });

        this.client.on('connect', () => {
          this.isConnected = true;
          console.log('✅ Redis connected successfully.');
        });

        this.client.on('error', (err) => {
          this.isConnected = false;
          console.warn('⚠️ Redis Connection Warning:', err.message || err);
        });

        this.client.connect().catch((err) => {
          console.warn('⚠️ Initial Redis connection failed:', err.message || err);
        });
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        console.warn('⚠️ Could not initialize Redis client:', message);
        this.client = null;
      }
    }
  }

  get isReady(): boolean {
    return this.isConnected && this.client !== null;
  }

  /**
   * Tenta adquirir o lease de posse do documento com Fencing Token monotônico (ownerGeneration)
   * e registra a URL interna do pod para relay multi-pod.
   */
  async acquireDocumentLease(
    documentId: string,
    podId: string = POD_ID,
    ttlSeconds = 15,
    internalUrl: string | undefined = POD_INTERNAL_URL
  ): Promise<DocumentLeaseResult> {
    const failClosed = process.env.REDIS_FAIL_CLOSED === 'true';
    if (!this.client || !this.isConnected) {
      if (failClosed) {
        return { acquired: false, ownerId: 'redis-unavailable', generation: 0 };
      }
      return { acquired: true, ownerId: podId, generation: 1, ownerInternalUrl: internalUrl };
    }

    try {
      const ownerKey = `editor:document:${documentId}:owner`;
      const genKey = `editor:document:${documentId}:generation`;
      const urlKey = `editor:document:${documentId}:ownerUrl`;

      // Tenta setar a chave de owner com NX (se não existir)
      const result = await this.client.set(ownerKey, podId, 'EX', ttlSeconds, 'NX');
      if (result === 'OK') {
        const gen = await this.client.incr(genKey);
        await this.client.expire(genKey, ttlSeconds * 4);
        if (internalUrl) {
          await this.client.set(urlKey, internalUrl, 'EX', ttlSeconds);
        }
        return { acquired: true, ownerId: podId, generation: gen, ownerInternalUrl: internalUrl };
      }

      const [currentOwner, genStr, ownerUrl] = await Promise.all([
        this.client.get(ownerKey),
        this.client.get(genKey),
        this.client.get(urlKey),
      ]);
      const resolvedOwner = currentOwner || podId;
      const generation = genStr ? parseInt(genStr, 10) : 1;

      if (resolvedOwner === podId && internalUrl) {
        await this.client.set(urlKey, internalUrl, 'EX', ttlSeconds);
      }

      return {
        acquired: resolvedOwner === podId,
        ownerId: resolvedOwner,
        generation,
        ownerInternalUrl: ownerUrl || (resolvedOwner === podId ? internalUrl : undefined),
      };
    } catch (err) {
      console.warn(`[Redis Lease Warning]: Falha ao adquirir lease para ${documentId}:`, err);
      if (failClosed) {
        return { acquired: false, ownerId: 'redis-error', generation: 0 };
      }
      return { acquired: true, ownerId: podId, generation: 1, ownerInternalUrl: internalUrl };
    }
  }
  /**
   * Renova atomicamente o lease de um documento mantido por este Pod
   */
  async renewDocumentLease(
    documentId: string,
    podId: string = POD_ID,
    ttlSeconds = 15
  ): Promise<boolean> {
    const failClosed = process.env.REDIS_FAIL_CLOSED === 'true';
    if (!this.client || !this.isConnected) return !failClosed;
    try {
      const ownerKey = `editor:document:${documentId}:owner`;
      const genKey = `editor:document:${documentId}:generation`;
      const urlKey = `editor:document:${documentId}:ownerUrl`;
      const renewed = await this.client.eval(
        RENEW_LEASE_LUA,
        3,
        ownerKey,
        genKey,
        urlKey,
        podId,
        String(ttlSeconds)
      );
      return Number(renewed) === 1;
    } catch (err) {
      console.warn(`[Redis Lease Warning]: Falha ao renovar lease para ${documentId}:`, err);
      return !failClosed;
    }
  }

  /**
   * Libera atomicamente o lease do documento (ex: encerramento da sala ou eviction)
   */
  async releaseDocumentLease(documentId: string, podId: string = POD_ID): Promise<boolean> {
    if (!this.client || !this.isConnected) return true;

    try {
      const ownerKey = `editor:document:${documentId}:owner`;
      const genKey = `editor:document:${documentId}:generation`;
      const urlKey = `editor:document:${documentId}:ownerUrl`;
      const released = await this.client.eval(
        RELEASE_LEASE_LUA,
        3,
        ownerKey,
        genKey,
        urlKey,
        podId
      );
      return Number(released) === 1;
    } catch (err) {
      console.warn(`[Redis Lease Warning]: Falha ao liberar lease para ${documentId}:`, err);
      return false;
    }
  }

  /**
   * Consulta o dono atual, a geração e a URL interna do pod de um documento
   */
  async getDocumentLease(
    documentId: string
  ): Promise<{ owner: string | null; generation: number; internalUrl?: string }> {
    if (!this.client || !this.isConnected) return { owner: null, generation: 0 };
    try {
      const [owner, genStr, internalUrl] = await Promise.all([
        this.client.get(`editor:document:${documentId}:owner`),
        this.client.get(`editor:document:${documentId}:generation`),
        this.client.get(`editor:document:${documentId}:ownerUrl`),
      ]);
      return {
        owner,
        generation: genStr ? parseInt(genStr, 10) : 0,
        internalUrl: internalUrl || undefined,
      };
    } catch {
      return { owner: null, generation: 0 };
    }
  }

  async getDocumentOwner(documentId: string): Promise<string | null> {
    const lease = await this.getDocumentLease(documentId);
    return lease.owner;
  }

  async getJson<T>(key: string): Promise<T | null> {
    if (!this.client || !this.isConnected) return null;
    try {
      const raw = await this.client.get(key);
      if (!raw) return null;
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  }

  async setJson(key: string, value: unknown, ttlSeconds: number): Promise<void> {
    if (!this.client || !this.isConnected || ttlSeconds <= 0) return;
    try {
      await this.client.set(key, JSON.stringify(value), 'EX', ttlSeconds);
    } catch (err) {
      console.warn(`[Redis Cache Warning]: Falha ao gravar chave ${key}:`, err);
    }
  }
}

export const redisService = new RedisService();
