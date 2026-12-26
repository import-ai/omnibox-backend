import { createHash } from 'node:crypto';

import { OpenAIMessageRole } from 'omniboxd/messages/entities/message.entity';

import type { WizardAgentRequestDto } from './dto/agent-request.dto';

// Sort keys recursively, including numeric-looking ones. Building a sorted
// object and then stringifying it would put array-index keys back in numeric order.
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return (
      '[' + value.map((item) => canonicalJson(item ?? null)).join(',') + ']'
    );
  }
  if (value === null || typeof value !== 'object' || value instanceof Date) {
    return JSON.stringify(value);
  }
  const fields = value as Record<string, unknown>;
  return (
    '{' +
    Object.keys(fields)
      .filter((key) => fields[key] !== undefined)
      .sort()
      .map((key) => JSON.stringify(key) + ':' + canonicalJson(fields[key]))
      .join(',') +
    '}'
  );
}

export function agentRequestTrace(body: WizardAgentRequestDto): string {
  const { messages = [] } = body;
  const query = body.query_persisted ? messages.at(-1) : undefined;
  return JSON.stringify({
    ...body,
    share_access_token: undefined,
    messages: undefined,
    query_message_id:
      query?.message.role === OpenAIMessageRole.USER ? query.id : undefined,
    messages_count: messages.length,
    messages_sha256: createHash('sha256')
      .update(canonicalJson(messages))
      .digest('hex'),
  });
}
