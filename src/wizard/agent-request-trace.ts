import { createHash } from 'node:crypto';

import type { Span } from '@opentelemetry/api';
import { OpenAIMessageRole } from 'omniboxd/messages/entities/message.entity';

import type { WizardAgentRequestDto } from './dto/agent-request.dto';

// v2 exports the function itself, despite its default export declaration.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const canonicalize: (input: unknown[]) => string = require('canonicalize');

export function recordAgentRequest(
  span: Pick<Span, 'isRecording' | 'setAttribute'> | undefined,
  body: WizardAgentRequestDto,
): void {
  if (!span?.isRecording()) return;

  const { messages = [] } = body;
  const query = body.query_persisted ? messages.at(-1) : undefined;
  let digest: string | undefined;
  try {
    digest = createHash('sha256').update(canonicalize(messages)).digest('hex');
  } catch (error) {
    span.setAttribute(
      'agent_request.messages_sha256_error',
      error instanceof Error ? error.name : 'Error',
    );
  }
  span.setAttribute(
    'agent_request',
    JSON.stringify({
      ...body,
      share_access_token: undefined,
      messages: undefined,
      query_message_id:
        query?.message.role === OpenAIMessageRole.USER ? query.id : undefined,
      messages_count: messages.length,
      messages_sha256: digest,
    }),
  );
}
