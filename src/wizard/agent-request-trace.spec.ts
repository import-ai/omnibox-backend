import { createHash } from 'node:crypto';

import { agentRequestTrace } from './agent-request-trace';
import type { WizardAgentRequestDto } from './dto/agent-request.dto';

function trace(messages: unknown[], persisted = true) {
  const body = {
    query: 'hi',
    query_persisted: persisted,
    share_access_token: 'private',
    messages,
  } as WizardAgentRequestDto;
  const before = JSON.stringify(body);
  const result = JSON.parse(agentRequestTrace(body));
  expect(JSON.stringify(body)).toBe(before);
  expect(result).not.toHaveProperty('messages');
  expect(result).not.toHaveProperty('share_access_token');
  expect(result.query).toBe(body.query);
  return result;
}

const digest = (json: string) =>
  createHash('sha256').update(json).digest('hex');

describe('agent request trace', () => {
  it('keeps the persisted user ID and hashes the full serialized history', () => {
    const first = {
      message: { role: 'assistant', tool_calls: [{ id: 't' }] },
      createdAt: new Date(0),
      attrs: undefined,
    };
    const last = { message: { role: 'user', content: 'hi' }, id: 'u' };
    const result = trace([first, last]);
    expect(result.query_message_id).toBe('u');
    expect(result.messages_count).toBe(2);
    expect(result.messages_sha256).toBe(
      digest(
        '[{"createdAt":"1970-01-01T00:00:00.000Z","message":{"role":"assistant","tool_calls":[{"id":"t"}]}},{"id":"u","message":{"content":"hi","role":"user"}}]',
      ),
    );
    const reversed = trace([last, first]);
    expect(reversed.messages_sha256).not.toBe(result.messages_sha256);
    expect(reversed).not.toHaveProperty('query_message_id');
    expect(trace([last], false)).not.toHaveProperty('query_message_id');
  });

  it('uses stable UTF-8 encoding and lexical keys at every depth', () => {
    const extra = { 2: [true, 1e-7, 1.5], 10: null };
    const message = { role: 'user', content: '你好\n', extra };
    const result = trace([{ message }]);
    expect(result.messages_sha256).toBe(
      '4df84a549572b6c8c15c55679318721b3d2a027576c24ad4394a66b878c0da8e',
    );
    expect(
      trace([{ message: { extra, content: '你好\n', role: 'user' } }]),
    ).toEqual(result);
    expect(
      trace([{ message: { ...message, content: 'edited' } }]).messages_sha256,
    ).not.toBe(result.messages_sha256);
  });

  it('hashes empty histories without inventing a query ID', () => {
    expect(trace([])).toEqual({
      query: 'hi',
      query_persisted: true,
      messages_count: 0,
      messages_sha256: digest('[]'),
    });
  });
});
