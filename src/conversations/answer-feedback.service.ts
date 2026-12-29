import { HttpStatus, Injectable } from '@nestjs/common';
import { I18nService } from 'nestjs-i18n';
import { AppException } from 'omniboxd/common/exceptions/app.exception';
import { DataSource } from 'typeorm';

import { ConversationsService } from './conversations.service';
import {
  AnswerFeedback,
  AnswerFeedbackRequestDto,
  AnswerFeedbackResponseDto,
  FeedbackState,
} from './dto/answer-feedback.dto';

// A stream can close an individual row successfully before the turn fails.
// Older answers have no timing; exclude intermediate rows by their children.
const eligibleAnswer = String.raw`
  m.deleted_at IS NULL AND m.status = 'success'
  AND m.message->>'role' = 'assistant'
  AND jsonb_typeof(m.message->'content') = 'string'
  AND COALESCE(m.message->'tool_calls', '[]') IN ('[]', 'null')
  AND COALESCE(m.attrs->'tool_call'->'interrupts', '[]') IN ('[]', 'null')
  AND COALESCE(m.attrs->>'answer_phase', m.attrs->'context'->>'answer_phase', 'answer') = 'answer'
  AND COALESCE(m.attrs->'answer_timing'->>'status', 'complete') = 'complete'
  AND m.attrs->>'turn_status' IS DISTINCT FROM 'stopped'
  AND m.attrs->>'stopped_before_output' IS DISTINCT FROM 'true'
  AND m.attrs->>'compact' IS NULL
  AND COALESCE(m.attrs->>'error_message', '') = ''
  AND COALESCE(m.attrs->>'error_code', '') = ''
  AND NOT EXISTS (
    SELECT 1 FROM messages child
    WHERE child.conversation_id = m.conversation_id AND child.parent_id = m.id
      AND child.deleted_at IS NULL AND child.attrs->'compact' IS NULL
      AND (child.message->>'role' <> 'user'
        OR COALESCE(child.attrs->'tool_call'->'decisions', '[]') NOT IN ('[]', 'null'))
  )`;

// Exclude citation-only answers and empty Markdown blocks. Keep actual code,
// images and punctuation, including a divider inside a nonempty code block.
function hasVisibleContent(content: unknown): boolean {
  if (typeof content !== 'string') return false;
  const body = content
    .replace(/\[\[\d+\]\](?:\([^)\s]+\))?/g, '')
    .replace(/[\u200B-\u200D\u2060\uFEFF]/gu, '');
  let fence = '';
  for (const line of body.split(/\r?\n/)) {
    const text = line.trim();
    if (!text) continue;
    if (fence) {
      if (!text.startsWith(fence) || !/^(`+|~+)$/.test(text)) return true;
      fence = '';
      continue;
    }
    if (/^(?: {4}|\t)/.test(line)) return true;
    const marker = text.match(/^(?:`{3,}|~{3,})/);
    if (marker) {
      // A backtick in the info string makes this inline text, not a fence.
      if (marker[0][0] === '`' && text.slice(marker[0].length).includes('`'))
        return true;
      fence = marker[0];
      continue;
    }
    if (
      /^(?:#{1,6}|[>*+-]|\d{1,9}[.)]|(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/.test(
        text,
      )
    )
      continue;
    return true;
  }
  return false;
}

interface Operation {
  message_id: string;
  state: FeedbackState;
  previous_state: FeedbackState;
  created_at: Date;
}

@Injectable()
export class AnswerFeedbackService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly conversations: ConversationsService,
    private readonly i18n: I18nService,
  ) {}

  /** Only the authenticated conversation routes call this, never the shared serializer. */
  async attach<
    T extends {
      mapping: Record<
        string,
        { id: string; message: { role?: unknown; content?: unknown } }
      >;
    },
  >(userId: string, conversationId: string, result: T): Promise<T> {
    const ids = Object.values(result.mapping)
      .filter(
        ({ message }) =>
          message.role === 'assistant' && hasVisibleContent(message.content),
      )
      .map(({ id }) => id);
    if (!ids.length) return result;
    const rows = await this.dataSource.query<
      (AnswerFeedback & { id: string })[]
    >(
      `SELECT m.id, COALESCE(f.state, 'none') AS state, COALESCE(f.revision, 0) AS revision
       FROM messages m
       LEFT JOIN LATERAL (
         SELECT state, revision FROM answer_feedback_operations
         WHERE message_id = m.id AND user_id = m.user_id
         ORDER BY revision DESC LIMIT 1
       ) f ON true
       WHERE m.conversation_id = $1 AND m.user_id = $2 AND m.id = ANY($3::uuid[])
         AND ${eligibleAnswer}`,
      [conversationId, userId, ids],
    );
    for (const { id, state, revision } of rows) {
      Object.assign(result.mapping[id], { feedback: { state, revision } });
    }
    return result;
  }

  async save(
    namespaceId: string,
    conversationId: string,
    userId: string,
    messageId: string,
    input: AnswerFeedbackRequestDto,
  ): Promise<AnswerFeedbackResponseDto> {
    await this.conversations.findOneForUserInNamespace(
      conversationId,
      userId,
      namespaceId,
    );
    return this.dataSource.transaction(async (tx) => {
      // Lock the answer first, including the first vote when no receipt exists.
      // Read the latest revision in a new statement after a concurrent writer commits.
      const [answer] = await tx.query<{ id: string; content: string }[]>(
        `SELECT m.id, m.message->>'content' AS content FROM messages m
         JOIN conversations c ON c.id = m.conversation_id AND c.user_id = m.user_id
         JOIN namespace_members member ON member.namespace_id = c.namespace_id AND member.user_id = c.user_id
         WHERE m.id = $1 AND m.conversation_id = $2 AND m.user_id = $3
           AND c.namespace_id = $4 AND c.deleted_at IS NULL AND member.deleted_at IS NULL
           AND ${eligibleAnswer}
         FOR UPDATE OF m FOR SHARE OF c, member`,
        [messageId, conversationId, userId, namespaceId],
      );
      if (!answer || !hasVisibleContent(answer.content)) {
        throw new AppException(
          this.i18n.t('conversation.errors.feedbackUnavailable'),
          'ANSWER_FEEDBACK_UNAVAILABLE',
          HttpStatus.NOT_FOUND,
        );
      }
      const [current] = await tx.query<AnswerFeedback[]>(
        `SELECT state, revision FROM answer_feedback_operations
         WHERE message_id = $1 AND user_id = $2 ORDER BY revision DESC LIMIT 1`,
        [messageId, userId],
      );
      const revision = (current?.revision ?? 0) + 1;
      const [created] = await tx.query<Operation[]>(
        `INSERT INTO answer_feedback_operations
           (user_id, operation_id, message_id, previous_state, state, revision, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, clock_timestamp())
         ON CONFLICT (user_id, operation_id) DO NOTHING
         RETURNING message_id, previous_state, state, created_at`,
        [
          userId,
          input.operation_id,
          messageId,
          current?.state ?? 'none',
          input.state,
          revision,
        ],
      );
      const operation =
        created ??
        (
          await tx.query<Operation[]>(
            `SELECT message_id, previous_state, state, created_at
         FROM answer_feedback_operations WHERE user_id = $1 AND operation_id = $2`,
            [userId, input.operation_id],
          )
        )[0];
      if (
        operation?.message_id !== answer.id ||
        operation.state !== input.state
      ) {
        throw new AppException(
          this.i18n.t('conversation.errors.feedbackConflict'),
          'ANSWER_FEEDBACK_CONFLICT',
          HttpStatus.CONFLICT,
        );
      }
      return {
        operation_id: input.operation_id,
        previous_state: operation.previous_state,
        state: operation.state,
        changed:
          Boolean(created) && operation.previous_state !== operation.state,
        saved_at: operation.created_at.toISOString(),
        feedback: created ? { state: operation.state, revision } : current,
      };
    });
  }
}
