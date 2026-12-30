import { randomUUID } from 'node:crypto';

import { ConfigService } from '@nestjs/config';
import { I18nService } from 'nestjs-i18n';
import { DataSource } from 'typeorm';

import { AnswerFeedbackService } from './answer-feedback.service';
import { ConversationsService } from './conversations.service';

const userId = randomUUID();
const messageId = randomUUID();
const input = { operation_id: randomUUID(), state: 'like' } as const;
const click = {
  platform: 'ios' as const,
  appVersion: '0.1.66',
  eventId: randomUUID(),
  exposureId: randomUUID(),
};

function setup(proUrl = 'test', previous = 'none') {
  const query = jest
    .fn()
    .mockResolvedValueOnce([{ id: messageId, content: 'private answer' }])
    .mockResolvedValueOnce([{ state: previous, revision: 1 }]);
  const authorize = jest.fn();
  const service = new AnswerFeedbackService(
    { transaction: (run) => run({ query }) } as unknown as DataSource,
    { findOneForUserInNamespace: authorize } as unknown as ConversationsService,
    { t: (key: string) => key } as I18nService,
    new ConfigService({ OBB_PRO_URL: proUrl }),
  );
  const vote = (context?: typeof click) =>
    service.save('ns', 'chat', userId, messageId, input, context);
  const operation = {
    message_id: messageId,
    state: 'like',
    previous_state: previous,
    created_at: new Date(),
  };
  return { vote, authorize, query, operation, service };
}

it('writes the vote and attribution in one insert, without exposing them in the response', async () => {
  const { vote, query, operation } = setup();
  query.mockResolvedValueOnce([operation]);
  await expect(vote(click)).resolves.toStrictEqual({
    ...input,
    previous_state: 'none',
    saved_at: operation.created_at.toISOString(),
    changed: true,
    feedback: { state: 'like', revision: 2 },
  });
  expect(query).toHaveBeenCalledTimes(3);
  expect(query).toHaveBeenLastCalledWith(
    expect.stringContaining('event_context, event_uuid, next_attempt_at'),
    [userId, input.operation_id, messageId, 'none', 'like', 2, click],
  );
});

it.each([
  ['no change', 'test', 'like', click],
  ['no attribution', 'test', 'none', undefined],
  ['no consumer', '', 'none', click],
] as const)(
  'does not schedule an event: %s',
  async (_, url, previous, context) => {
    const { vote, query, operation } = setup(url, previous);
    query.mockResolvedValueOnce([operation]);
    await expect(vote(context)).resolves.toMatchObject({
      changed: previous !== 'like',
    });
    expect(query.mock.calls[2][1][6]).toBeNull();
  },
);

it('reads the original receipt on replay without rescheduling delivery', async () => {
  const { vote, query, operation } = setup();
  query.mockResolvedValueOnce([]).mockResolvedValueOnce([operation]);
  await expect(vote(click)).resolves.toMatchObject({ changed: false });
  expect(query.mock.calls[2][0]).toContain(
    'ON CONFLICT (user_id, operation_id) DO NOTHING',
  );
  expect(query).toHaveBeenCalledTimes(4);
});

it('rejects unauthorized feedback before any writes', async () => {
  const { vote, authorize, query } = setup();
  authorize.mockRejectedValueOnce(new Error('denied'));
  await expect(vote(click)).rejects.toThrow('denied');
  expect(query).not.toHaveBeenCalled();
});

it('refuses a late write but still returns the original receipt for a retry', async () => {
  const { query, operation, service } = setup('test', 'dislike');
  const stale = () =>
    service.save('ns', 'chat', userId, messageId, input, click, 0);
  query.mockResolvedValueOnce([]);
  await expect(stale()).rejects.toMatchObject({
    status: 409,
    data: { feedback: { state: 'dislike', revision: 1 } },
  });
  expect(query.mock.calls.some(([sql]) => sql.includes('INSERT'))).toBe(false);
  query
    .mockResolvedValueOnce([{ id: messageId, content: 'answer' }])
    .mockResolvedValueOnce([{ state: 'dislike', revision: 2 }])
    .mockResolvedValueOnce([operation]);
  await expect(stale()).resolves.toMatchObject({
    changed: false,
    feedback: { state: 'dislike', revision: 2 },
    saved_at: operation.created_at.toISOString(),
  });
  expect(query.mock.calls.some(([sql]) => sql.includes('INSERT'))).toBe(false);
});
