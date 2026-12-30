import { randomUUID } from 'node:crypto';

import { ConfigService } from '@nestjs/config';
import { Conversation } from 'omniboxd/conversations/entities/conversation.entity';
import {
  Message,
  MessageStatus,
  OpenAIMessageRole,
} from 'omniboxd/messages/entities/message.entity';
import { TestClient } from 'test/test-client';
import { DataSource } from 'typeorm';

describe('Private answer feedback', () => {
  let client: TestClient;
  let db: DataSource;
  let conversation: Conversation;
  let question: Message;
  let base: string;

  beforeAll(async () => {
    client = await TestClient.create();
    db = client.app.get(DataSource);
  });

  beforeEach(async () => {
    conversation = await db.getRepository(Conversation).save({
      userId: client.user.id,
      namespaceId: client.namespace.id,
      title: 'Answer feedback',
    });
    base = `/api/v1/namespaces/${client.namespace.id}/conversations/${conversation.id}`;
    question = await db.getRepository(Message).save({
      userId: client.user.id,
      conversationId: conversation.id,
      status: MessageStatus.SUCCESS,
      message: { role: OpenAIMessageRole.USER, content: 'Question' },
    });
  });

  afterEach(async () => {
    if (conversation) {
      await db
        .getRepository(Message)
        .delete({ conversationId: conversation.id });
      await db.getRepository(Conversation).delete(conversation.id);
    }
  });

  afterAll(async () => {
    await client?.close();
  });

  function answer(overrides: Partial<Message> = {}) {
    return db.getRepository(Message).save({
      userId: client.user.id,
      conversationId: conversation.id,
      parentId: question.id,
      status: MessageStatus.SUCCESS,
      message: { role: OpenAIMessageRole.ASSISTANT, content: 'Answer' },
      ...overrides,
    });
  }

  function vote(id: string, state: string, operationId: string = randomUUID()) {
    return client
      .put(`${base}/messages/${id}/feedback`)
      .send({ state, operation_id: operationId });
  }

  it('keeps regenerated versions independent across history, details, and replay', async () => {
    const a = await answer();
    const b = await answer();
    const operation = randomUUID();
    const liked = await vote(a.id, 'like', operation).expect(200);
    expect(liked.body).toMatchObject({
      previous_state: 'none',
      state: 'like',
      changed: true,
      operation_id: operation,
      feedback: { state: 'like', revision: 1 },
    });
    const page = await client
      .get(`${base}/messages?branch_node_id=${a.id}`)
      .expect(200);
    expect(page.body.mapping[a.id].feedback).toEqual(liked.body.feedback);
    expect(page.body.mapping[question.id]).not.toHaveProperty('feedback');
    const branch = await client
      .get(`${base}/messages?branch_node_id=${b.id}`)
      .expect(200);
    expect(branch.body.mapping[b.id].feedback).toEqual({
      state: 'none',
      revision: 0,
    });
    await vote(b.id, 'like', operation).expect(409);
    await vote(a.id, 'dislike', operation).expect(409);
    await vote(b.id, 'like').expect(200);
    const switched = await vote(a.id, 'dislike').expect(200);
    expect(switched.body).toMatchObject({
      previous_state: 'like',
      state: 'dislike',
      changed: true,
    });
    const cancelled = await vote(a.id, 'none').expect(200);
    expect(cancelled.body.feedback).toEqual({ state: 'none', revision: 3 });
    const replay = await vote(a.id, 'like', operation).expect(200);
    expect(replay.body).toMatchObject({
      changed: false,
      saved_at: liked.body.saved_at,
      feedback: cancelled.body.feedback,
    });
    for (const path of ['', `/messages/details?ids=${a.id},${b.id}`]) {
      const result = (await client.get(base + path).expect(200)).body;
      expect(result.mapping[a.id].feedback).toEqual(cancelled.body.feedback);
      expect(result.mapping[b.id].feedback).toEqual(liked.body.feedback);
    }
    const unchanged = await vote(a.id, 'none').expect(200);
    expect(unchanged.body.changed).toBe(false);
    const saved = await db
      .getRepository(Conversation)
      .findOneByOrFail({ id: conversation.id });
    expect(saved.updatedAt).toEqual(conversation.updatedAt);
  });

  it('stores one attributed event per web change across retries', async () => {
    const a = await answer();
    const exposureId = randomUUID();
    const clicks = [
      '01941f66-f431-7362-a36e-72a2241ea6df',
      '01941f66-f431-7362-a36e-72a2241ea6e0',
      '01941f66-f431-7362-a36e-72a2241ea6e1',
    ];
    const states = ['like', 'dislike', 'none'];
    const config = client.app.get(ConfigService);
    const original = config.get<string>('OBB_PRO_URL');
    config.set('OBB_PRO_URL', 'http://localhost');
    try {
      for (const [index, state] of states.entries()) {
        const operation = randomUUID();
        const send = () =>
          client
            .put(`${base}/messages/${a.id}/feedback`)
            .set('X-Client-Platform', 'web')
            .set('X-Client-Version', '41f6ac210')
            .set('X-PostHog-Event-Id', clicks[index])
            .set('X-PostHog-Exposure-Id', exposureId)
            .query({ expected_revision: index })
            .send({ state, operation_id: operation })
            .expect(200);
        const saved = await send();
        expect(saved.body.feedback).toEqual({ state, revision: index + 1 });
        expect((await send()).body.changed).toBe(false);
      }
      const rows = await db.query(
        'SELECT state, event_uuid, event_context FROM answer_feedback_operations WHERE message_id = $1 ORDER BY revision',
        [a.id],
      );
      expect(rows).toEqual(
        states.map((state, index) => ({
          state,
          event_uuid: expect.any(String),
          event_context: {
            platform: 'web',
            appVersion: '41f6ac210',
            exposureId,
            eventId: clicks[index],
          },
        })),
      );
    } finally {
      config.set('OBB_PRO_URL', original);
    }
  });

  it('fences older writes without rejecting a replay or losing a cancellation', async () => {
    const a = await answer();
    const url = `${base}/messages/${a.id}/feedback`;
    const save = (state: string, revision: number, operation = randomUUID()) =>
      client
        .put(url)
        .query({ expected_revision: revision })
        .send({ state, operation_id: operation });
    const operation = randomUUID();
    await save('dislike', 0, operation).expect(200);
    const late = await save('like', 0).expect(409);
    expect(late.body.feedback).toEqual({ state: 'dislike', revision: 1 });
    await save('none', 1).expect(200);
    await save('dislike', 1).expect(409);
    const replay = await save('dislike', 0, operation).expect(200);
    expect(replay.body).toMatchObject({
      changed: false,
      feedback: { state: 'none', revision: 2 },
    });
  });

  it('serializes simultaneous taps and deduplicates concurrent retries', async () => {
    const a = await answer();
    const operation = randomUUID();
    const retries = await Promise.all([
      vote(a.id, 'like', operation),
      vote(a.id, 'like', operation),
    ]);
    expect(retries.map((r) => r.body.changed).sort()).toEqual([false, true]);
    const replies = await Promise.all([
      vote(a.id, 'dislike'),
      vote(a.id, 'none'),
    ]);
    const states = replies
      .map((r) => r.body.feedback)
      .sort((x, y) => x.revision - y.revision);
    expect(states.map((s) => s.revision)).toEqual([2, 3]);
    const page = await client
      .get(`${base}/messages?branch_node_id=${a.id}`)
      .expect(200);
    expect(page.body.mapping[a.id].feedback).toEqual(states[1]);
  });

  it('rejects malformed, stopped, failed, empty and intermediate messages', async () => {
    const valid = await answer();
    await vote(valid.id, 'both').expect(400);
    await vote(valid.id, 'like', 'bad-id').expect(400);
    await vote(question.id, 'like').expect(404);
    const intermediate = await answer();
    const invalid = [
      intermediate,
      await answer({ parentId: intermediate.id, status: MessageStatus.FAILED }),
      await answer({ status: MessageStatus.PENDING }),
      await answer({ status: MessageStatus.STOPPED }),
      await answer({ attrs: { stopped_before_output: true } }),
      await answer({ attrs: { compact: { status: 'compacted' } } }),
      await answer({ attrs: { error_code: 'FAILED' } }),
      await answer({
        message: {
          role: OpenAIMessageRole.ASSISTANT,
          content: 'tool',
          tool_calls: [{ id: 'call-1' }],
        },
      }),
      await answer({ status: MessageStatus.STREAMING }),
      await answer({ status: MessageStatus.INTERRUPTED }),
      await answer({ attrs: { turn_status: 'stopped' } }),
      await answer({ attrs: { context: { answer_phase: 'process' } } }),
      await answer({
        attrs: { tool_call: { interrupts: [{ id: 'pending' }] } },
      }),
      await answer({
        message: {
          role: OpenAIMessageRole.ASSISTANT,
          content: ' [[1]](C1)\u200B ',
        },
      }),
      ...(await Promise.all(
        (['failed', 'paused', 'stopped', 'running'] as const).map((status) =>
          answer({
            attrs: {
              answer_timing: {
                version: 1,
                status,
                answer_id: randomUUID(),
                run_id: randomUUID(),
                started_at: new Date().toISOString(),
              },
            },
          }),
        ),
      )),
    ];
    const ids = invalid.map((m) => m.id).join(',');
    const details = await client
      .get(`${base}/messages/details?ids=${ids}`)
      .expect(200);
    for (const item of invalid) {
      expect(details.body.mapping[item.id]).not.toHaveProperty('feedback');
      await vote(item.id, 'like').expect(404);
    }
  });

  it('skips empty Markdown without blocking code, images, or punctuation', async () => {
    const content = (value: string) =>
      answer({
        message: { role: OpenAIMessageRole.ASSISTANT, content: value },
      });
    const empty = [
      '#',
      '>',
      '-',
      '---',
      '```js\n```',
      ' \n\t ',
      '[[2]](C2)\u200B',
      '> ---',
      '> #',
      '[source]: https://example.com',
      '[ ](https://example.com)',
    ];
    const visible = [
      '[]',
      '!?',
      '`code`',
      '```code```',
      '```ts\n---\n```',
      '![](image)',
      '> Visible text',
      '[source](https://example.com)',
    ];
    const items = await Promise.all([...empty, ...visible].map(content));
    const details = await client
      .get(`${base}/messages/details?ids=${items.map((m) => m.id).join(',')}`)
      .expect(200);
    for (const [index, item] of items.entries()) {
      const allowed = index >= empty.length;
      expect(Boolean(details.body.mapping[item.id].feedback)).toBe(allowed);
      await vote(item.id, 'like').expect(allowed ? 200 : 404);
    }
  });

  it('keeps state out of read-only snapshots even for the owner', async () => {
    const a = await answer();
    await vote(a.id, 'dislike').expect(200);
    const created = await client
      .post(`/api/v1/namespaces/${client.namespace.id}/conversation-shares`)
      .send({
        conversation_id: conversation.id,
        channel: 'copy_link',
        answer_ids: [a.id],
      })
      .expect(201);
    const path = `/api/v1/conversation-shares/${created.body.id}`;
    try {
      const owner = await client.get(path).expect(200);
      const visitor = await client.request().get(path).expect(200);
      expect(JSON.stringify(owner.body)).not.toContain('"feedback"');
      expect(JSON.stringify(visitor.body)).not.toContain('"feedback"');
    } finally {
      await db.query('DELETE FROM conversation_shares WHERE id = $1', [
        created.body.id,
      ]);
    }
  });

  it('limits both reads and writes to the current owner, conversation and live message', async () => {
    const a = await answer();
    await vote(a.id, 'like').expect(200);
    const other = new TestClient(client.app);
    await other.signUp();
    await other.get(base).expect(403);
    await other
      .put(`${base}/messages/${a.id}/feedback`)
      .send({ state: 'dislike', operation_id: randomUUID() })
      .expect(403);
    await vote('invalid', 'none').expect(400);
    const different = await db.getRepository(Conversation).save({
      userId: client.user.id,
      namespaceId: client.namespace.id,
      title: 'Another conversation',
    });
    try {
      const path = base.replace(conversation.id, different.id);
      await client
        .put(`${path}/messages/${a.id}/feedback`)
        .send({ state: 'none', operation_id: randomUUID() })
        .expect(404);
    } finally {
      await db.getRepository(Conversation).delete(different.id);
    }
    await db.getRepository(Message).softDelete(a.id);
    await vote(a.id, 'none').expect(404);
  });

  it('checks membership again on every save, including retries', async () => {
    const a = await answer();
    const operation = randomUUID();
    await vote(a.id, 'like', operation).expect(200);
    const args = [client.namespace.id, client.user.id];
    await db.query(
      'UPDATE namespace_members SET deleted_at = now() WHERE namespace_id = $1 AND user_id = $2',
      args,
    );
    try {
      await vote(a.id, 'like', operation).expect(403);
      await vote(a.id, 'none').expect(403);
    } finally {
      await db.query(
        'UPDATE namespace_members SET deleted_at = NULL WHERE namespace_id = $1 AND user_id = $2',
        args,
      );
    }
    const detail = await client.get(base).expect(200);
    expect(detail.body.mapping[a.id].feedback).toEqual({
      state: 'like',
      revision: 1,
    });
  });
});
