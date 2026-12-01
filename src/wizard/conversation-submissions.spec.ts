import { ConversationSubmissions } from 'omniboxd/wizard/conversation-submissions';

describe('ConversationSubmissions ended approvals', () => {
  function createQueue() {
    const fields = new Map<string, Record<string, string>>();
    const redis = {
      hGet: jest.fn(
        (key: string, field: string) => fields.get(key)?.[field] ?? null,
      ),
      hSet: jest.fn((key: string, field: string, value: string) => {
        fields.set(key, { ...(fields.get(key) ?? {}), [field]: value });
        return 1;
      }),
      expire: jest.fn(),
    };
    return {
      queue: new ConversationSubmissions(redis as any, 'submissions'),
      redis,
      fields,
    };
  }

  it('stores and reads the ended approval ids of a submission', async () => {
    const { queue, redis } = createQueue();

    await queue.recordEndedApproval('scope-key', 'request-1', 'approval-1');

    expect(redis.hSet).toHaveBeenCalledWith(
      'scope-key:request-1',
      'ended_approvals',
      JSON.stringify(['approval-1']),
    );
    await expect(
      queue.endedApprovals('scope-key', 'request-1'),
    ).resolves.toEqual(['approval-1']);
  });

  it('accumulates several ids and deduplicates a repeat', async () => {
    const { queue, redis } = createQueue();

    await queue.recordEndedApproval('scope-key', 'request-1', 'approval-1');
    await queue.recordEndedApproval('scope-key', 'request-1', 'approval-2');
    await queue.recordEndedApproval('scope-key', 'request-1', 'approval-1');

    expect(redis.hSet).toHaveBeenCalledTimes(2);
    await expect(
      queue.endedApprovals('scope-key', 'request-1'),
    ).resolves.toEqual(['approval-1', 'approval-2']);
  });

  it('does not set a TTL so a long retry keeps the record', async () => {
    const { queue, redis } = createQueue();

    await queue.recordEndedApproval('scope-key', 'request-1', 'approval-1');

    expect(redis.expire).not.toHaveBeenCalled();
  });

  it('returns an empty list for a missing record', async () => {
    const { queue } = createQueue();

    await expect(
      queue.endedApprovals('scope-key', 'request-1'),
    ).resolves.toEqual([]);
  });

  it.each([
    ['malformed JSON', 'not-json'],
    ['a non-array value', JSON.stringify({ approval: 'approval-1' })],
    ['a non-string element', JSON.stringify(['approval-1', 2])],
  ])('returns an empty list for %s', async (_name, stored) => {
    const { queue, fields } = createQueue();
    fields.set('scope-key:request-1', { ended_approvals: stored });

    await expect(
      queue.endedApprovals('scope-key', 'request-1'),
    ).resolves.toEqual([]);
  });
});
