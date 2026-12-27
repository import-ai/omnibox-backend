import { createHash } from 'node:crypto';

import { recordAgentRequest } from './agent-request-trace';
import type { WizardAgentRequestDto } from './dto/agent-request.dto';

function record(messages: unknown[], persisted = true, error?: string) {
  const body = {
    query: 'hi',
    query_persisted: persisted,
    share_access_token: 'private',
    messages,
  } as WizardAgentRequestDto;
  const before = JSON.stringify(body);
  const setAttribute = jest.fn();
  recordAgentRequest({ isRecording: () => true, setAttribute }, body);
  const attrs = Object.fromEntries(setAttribute.mock.calls);
  expect(attrs['agent_request.messages_sha256_error']).toBe(error);
  expect(JSON.stringify(body)).toBe(before);
  const result = JSON.parse(attrs.agent_request);
  expect(result).not.toHaveProperty('messages');
  expect(result).not.toHaveProperty('share_access_token');
  expect(result.query).toBe('hi');
  return result;
}

const user = { id: 'q', message: { content: 'hi', role: 'user' } };
const digest = (json: string) =>
  createHash('sha256').update(json).digest('hex');

it('hashes the original history in order and only reports a persisted user ID', () => {
  const tool = {
    createdAt: new Date(0),
    attrs: undefined,
    message: { role: 'tool' },
  };
  const result = record([tool, user]);
  expect(result.query_message_id).toBe('q');
  expect(result.messages_count).toBe(2);
  const expected = JSON.stringify([tool, user]);
  expect(result.messages_sha256).toBe(digest(expected));
  const reversed = record([user, tool]);
  expect(reversed.messages_sha256).not.toBe(result.messages_sha256);
  expect(reversed).not.toHaveProperty('query_message_id');
  expect(record([user], false)).not.toHaveProperty('query_message_id');
  expect(record([]).messages_sha256).toBe(digest('[]'));
});

it('uses stable UTF-8 encoding and lexical keys at every depth', () => {
  const extra = { 2: [true, 1e-7, 1.5], 10: null };
  const message = { role: 'user', content: '你好\n', extra };
  const { messages_sha256: hash } = record([{ message }]);
  expect(hash).toBe(
    '4df84a549572b6c8c15c55679318721b3d2a027576c24ad4394a66b878c0da8e',
  );
  const reordered = { extra, content: '你好\n', role: 'user' };
  expect(record([{ message: reordered }]).messages_sha256).toBe(hash);
  message.content = 'edited';
  expect(record([{ message }]).messages_sha256).not.toBe(hash);
});

it('reports a failed digest on the span and keeps the remaining fields', () => {
  const result = record([{ message: { value: NaN } }, user], true, 'Error');
  expect(result).toMatchObject({ query_message_id: 'q', messages_count: 2 });
  expect(result).not.toHaveProperty('messages_sha256');
});
