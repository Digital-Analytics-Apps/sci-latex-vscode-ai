import { describe, expect, it, vi } from 'vitest';
import { ChangeSet } from '@codemirror/state';
import { WsClientMessageSchema } from '../documents.schema';
import { DocumentsService } from '../documents.service';
import { IDocumentsRepository } from '../documents.repository';
import { RedisService } from '../../../infra/redis/redis.service';

describe('Documents Protocol & Security Validation', () => {
  it('WsClientMessageSchema deve validar PUSH_UPDATES com ChangeSetJson válido e rejeitar payloads malformados', () => {
    const valid = WsClientMessageSchema.safeParse({
      type: 'PUSH_UPDATES',
      file: 'main.tex',
      version: 0,
      epoch: 'epoch-1',
      updates: [
        {
          clientID: 'tab-abc',
          changes: ChangeSet.of([{ from: 0, insert: 'Hello' }], 0).toJSON(),
        },
      ],
    });
    expect(valid.success).toBe(true);

    const malformedComment = WsClientMessageSchema.safeParse({
      type: 'ADD_COMMENT',
    });
    expect(malformedComment.success).toBe(false);

    const invalidChanges = WsClientMessageSchema.safeParse({
      type: 'PUSH_UPDATES',
      file: 'main.tex',
      version: 0,
      updates: [{ clientID: 'tab-abc', changes: { bad: true } }],
    });
    expect(invalidChanges.success).toBe(false);
  });

  it('checkDocumentAccess deve impor read-only para REVIEWER e bloquear não-membros', async () => {
    const repo = {
      getProjectAccess: vi
        .fn()
        .mockResolvedValueOnce({
          exists: true,
          coordinatorId: null,
          managerId: null,
          memberRole: 'REVIEWER',
        })
        .mockResolvedValueOnce({
          exists: true,
          coordinatorId: null,
          managerId: null,
          memberRole: null,
        })
        .mockResolvedValueOnce({
          exists: true,
          coordinatorId: null,
          managerId: null,
          memberRole: 'AUTHOR',
        }),
    } as unknown as IDocumentsRepository;

    const service = new DocumentsService(repo);

    const reviewerAccess = await service.checkDocumentAccess('u-rev', 'REVIEWER', 'doc-1');
    expect(reviewerAccess.allowed).toBe(true);
    expect(reviewerAccess.isReadOnly).toBe(true);

    const outsiderAccess = await service.checkDocumentAccess('u-out', 'AUTHOR', 'doc-1');
    expect(outsiderAccess.allowed).toBe(false);

    const authorAccess = await service.checkDocumentAccess('u-auth', 'AUTHOR', 'doc-1');
    expect(authorAccess.allowed).toBe(true);
    expect(authorAccess.isReadOnly).toBe(false);
  });

  it('RedisService deve respeitar REDIS_FAIL_CLOSED quando indisponível', async () => {
    const prev = process.env.REDIS_FAIL_CLOSED;
    process.env.REDIS_FAIL_CLOSED = 'true';
    try {
      const redis = new RedisService();
      const lease = await redis.acquireDocumentLease('doc-1', 'pod-a', 15);
      expect(lease.acquired).toBe(false);
      expect(await redis.renewDocumentLease('doc-1', 'pod-a', 15)).toBe(false);
    } finally {
      if (prev === undefined) {
        delete process.env.REDIS_FAIL_CLOSED;
      } else {
        process.env.REDIS_FAIL_CLOSED = prev;
      }
    }
  });
});
