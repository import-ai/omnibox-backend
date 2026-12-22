import {
  Message,
  MessageStatus as S,
  OpenAIMessageRole as R,
} from './entities/message.entity';
import { MessagesService } from './messages.service';

function fixture(rows: Message[]) {
  const repo = {
    create: (value: any) => value,
    find: jest.fn(() => Promise.resolve(rows.map((m) => structuredClone(m)))),
    findOneOrFail: jest.fn(({ where }) =>
      Promise.resolve(structuredClone(rows.find((m) => m.id === where.id)!)),
    ),
    findOneByOrFail: jest.fn(({ id }) =>
      Promise.resolve(structuredClone(rows.find((m) => m.id === id)!)),
    ),
    findOneBy: jest.fn(({ id }) =>
      Promise.resolve(structuredClone(rows.find((m) => m.id === id) ?? null)),
    ),
    save: jest.fn((message: Message) => {
      const i = rows.findIndex((m) => m.id === message.id);
      if (i >= 0) rows[i] = structuredClone(message);
      else rows.push(message);
      return Promise.resolve(message);
    }),
  };
  const manager: any = { getRepository: () => repo, save: repo.save };
  manager.transaction = (fn: any) => Promise.resolve(fn(manager));
  const service = new MessagesService(
    repo as any,
    {} as any,
    { manager, transaction: manager.transaction } as any,
    {} as any,
    {} as any,
    { t: (key: string) => key } as any,
  );
  return { service, repo, rows };
}
function row(
  id: string,
  parentId: string | null,
  role: R,
  status = S.SUCCESS,
  attrs: any = {},
  toolCallId?: string,
): Message {
  return {
    id,
    parentId,
    conversationId: 'c',
    userId: null,
    createdAt: new Date(Number(id.replace(/\D/g, '')) || 1),
    status,
    attrs,
    message: { role, ...(toolCallId ? { tool_call_id: toolCallId } : {}) },
    inputTokenCached: 0,
    inputTokenUncached: 0,
    outputToken: 0,
  } as Message;
}

describe('stopped turn persistence', () => {
  it('stops the selected turn and keeps completed outcomes, siblings and earlier turns', async () => {
    const rows = [
      row('q1', null, R.USER),
      row('old', 'q1', R.ASSISTANT, S.STREAMING),
      row('q2', null, R.USER),
      row('a2', 'q2', R.ASSISTANT),
      row(
        'ok',
        'a2',
        R.TOOL,
        S.SUCCESS,
        { tool_call: { status: 'success' } },
        'ok',
      ),
      row(
        'pending',
        'ok',
        R.TOOL,
        S.STREAMING,
        { turn_id: 'q2', turn_run_id: 'run2' },
        'pending',
      ),
      row('sibling', 'q2', R.ASSISTANT, S.STREAMING, {
        turn_id: 'q2',
        turn_run_id: 'other',
      }),
    ];
    rows[3].message.tool_calls = [
      { id: 'ok' },
      { id: 'pending' },
      { id: 'unstarted' },
    ];
    const { service } = fixture(rows);
    await service.stopRunning('n', 'c', undefined, 'pending');
    expect(rows.find((m) => m.id === 'pending')?.status).toBe(S.STOPPED);
    expect(rows.find((m) => m.id === 'pending')?.attrs?.tool_call?.status).toBe(
      'stopped',
    );
    expect(rows.find((m) => m.id === 'ok')?.attrs?.tool_call?.status).toBe(
      'success',
    );
    expect(rows.find((m) => m.id === 'a2')?.attrs?.turn_status).toBe('stopped');
    expect(rows.find((m) => m.id === 'old')?.status).toBe(S.STREAMING);
    expect(rows.find((m) => m.id === 'sibling')?.status).toBe(S.STREAMING);
    expect(rows.find((m) => m.id === 'q2')?.attrs?.stopped_runs).toEqual([
      'run2',
    ]);
    await service.stopRunning('n', 'c', undefined, 'pending');
    expect(rows.find((m) => m.id === 'q2')?.attrs?.stopped_runs).toEqual([
      'run2',
    ]);
  });
  it('persists cancellation for an unstarted declared tool without inventing a tool ID', async () => {
    const rows = [row('q', null, R.USER), row('a', 'q', R.ASSISTANT)];
    rows[1].message.tool_calls = [{ id: 'not-started' }];
    const { service } = fixture(rows);
    await service.stopRunning('n', 'c', undefined, 'a');
    expect(rows[1].attrs?.turn_status).toBe('stopped');
    expect(rows).toHaveLength(2);
  });
  it('does not mark a normally completed turn cancelled', async () => {
    const { service, rows } = fixture([
      row('q', null, R.USER),
      row('a', 'q', R.ASSISTANT),
    ]);
    await expect(service.stopRunning('n', 'c', undefined)).resolves.toBeNull();
    expect(rows[1].attrs?.turn_status).toBeUndefined();
  });
  it('accepts the background tool result exactly once after its stream row closes', async () => {
    const { service, rows } = fixture([
      row(
        'tool',
        null,
        R.TOOL,
        S.SUCCESS,
        { tool_call: { status: 'running' } },
        'call',
      ),
    ]);
    const delta = {
      response_type: 'delta' as const,
      message: { tool_call_id: 'call', content: 'created' },
      attrs: { tool_call: { status: 'success' as const } },
    };
    await service.updateDelta('tool', delta);
    await service.updateDelta('tool', delta);
    expect(rows[0].message.content).toBe('created');
    expect(rows[0].attrs?.tool_call?.status).toBe('success');
    expect(rows[0].status).toBe(S.SUCCESS);
  });
  it('settles usage for an already closed assistant message only once', async () => {
    const { service, rows } = fixture([row('a', null, R.ASSISTANT)]);
    const usage = {
      prompt_tokens: 120,
      completion_tokens: 20,
      prompt_tokens_details: { cached_tokens: 100 },
    };
    await expect(
      service.settleInterruptedUsage('a', usage),
    ).resolves.toMatchObject({
      inputTokenCached: 100,
      inputTokenUncached: 20,
      outputToken: 20,
      status: S.SUCCESS,
    });
    await expect(
      service.settleInterruptedUsage('a', usage),
    ).resolves.toBeUndefined();
    expect(rows[0].outputToken).toBe(20);
  });

  it('keeps stopped messages stopped after late deltas, EOS and checkpoints', async () => {
    const { service, rows } = fixture([
      row('q', null, R.USER),
      row(
        't',
        'q',
        R.TOOL,
        S.STOPPED,
        { turn_id: 'q', turn_run_id: 'run', tool_call: { status: 'stopped' } },
        'call',
      ),
    ]);
    await service.updateDelta('t', {
      response_type: 'delta',
      message: { content: 'late' },
    });
    await service.update('t', 'n', 'c', { status: S.SUCCESS }, false);
    await service.saveCheckpoint('t', {
      response_type: 'checkpoint',
      checkpoint: { late: true },
    });
    expect(rows[1].status).toBe(S.STOPPED);
    expect(rows[1].message.content).toBeUndefined();
    expect(rows[1].attrs?.context).toBeUndefined();
  });
  it('cancels before BOS and prevents a later BOS from creating a row', async () => {
    const { service, rows } = fixture([row('q', null, R.USER)]);
    await service.stopRunning('n', 'c', undefined, 'q', {
      id: 'early-run',
      queryId: 'q',
    });
    await expect(
      service.create(
        'n',
        'c',
        null,
        {
          message: { role: R.TOOL },
          parentId: 'q',
          attrs: { turn_id: 'q', turn_run_id: 'early-run' },
        },
        false,
      ),
    ).rejects.toMatchObject({ code: 'STREAM_CANCELED' });
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({
      parentId: 'q',
      status: S.STOPPED,
      message: { role: R.ASSISTANT, content: '' },
      attrs: {
        turn_id: 'q',
        turn_run_id: 'early-run',
        stopped_before_output: true,
      },
    });
    await service.stopRunning('n', 'c', undefined, 'q', {
      id: 'early-run',
      queryId: 'q',
    });
    expect(rows).toHaveLength(2);
  });

  it('does not manufacture a reply for an approval or an existing partial answer', async () => {
    const decision = fixture([
      row('d', null, R.USER, S.SUCCESS, {
        tool_call: { decisions: [{ type: 'approve' }] },
      }),
    ]);
    await decision.service.stopRunning('n', 'c', undefined, 'd', {
      id: 'resume',
      queryId: 'd',
    });
    expect(decision.rows).toHaveLength(1);
    const partial = row('a', 'q', R.ASSISTANT, S.STREAMING, {
      turn_id: 'q',
      turn_run_id: 'run',
    });
    partial.message.content = 'partial';
    const answer = fixture([row('q', null, R.USER), partial]);
    await answer.service.stopRunning('n', 'c', undefined, 'a', {
      id: 'run',
      queryId: 'q',
    });
    expect(answer.rows).toHaveLength(2);
    expect(answer.rows[1]).toMatchObject({
      status: S.STOPPED,
      message: { content: 'partial' },
    });
  });

  it('does not insert a second reply if BOS won before the turn lock', async () => {
    const { service, rows } = fixture([
      row('q', null, R.USER),
      row('a', 'q', R.ASSISTANT, S.STREAMING, {
        turn_id: 'q',
        turn_run_id: 'run',
      }),
    ]);
    await service.stopRunning('n', 'c', undefined, 'q', {
      id: 'run',
      queryId: 'q',
    });
    expect(rows).toHaveLength(2);
    expect(rows[1].status).toBe(S.STOPPED);
    expect(rows[1].attrs?.stopped_before_output).toBeUndefined();
  });
});

test('approval-resume cancellation locks and marks the decision root used by BOS', async () => {
  const question = row('q', null, R.USER);
  const assistant = row('a', 'q', R.ASSISTANT, S.INTERRUPTED);
  assistant.message.tool_calls = [{ id: 'call' }];
  const decision = row('d', 'a', R.USER, S.SUCCESS, {
    tool_call: { decisions: [{ type: 'approve' }] },
  });
  const tool = row(
    't',
    'd',
    R.TOOL,
    S.STREAMING,
    { turn_id: 'd', turn_run_id: 'resumed' },
    'call',
  );
  const { service, rows } = fixture([question, assistant, decision, tool]);
  await service.stopRunning('n', 'c', undefined, 't', {
    id: 'resumed',
    queryId: 'd',
  });
  expect(rows.find((m) => m.id === 'd')?.attrs?.stopped_runs).toEqual([
    'resumed',
  ]);
  expect(rows.find((m) => m.id === 'q')?.attrs?.stopped_runs).toBeUndefined();
  await expect(
    service.create(
      'n',
      'c',
      null,
      {
        message: { role: R.TOOL },
        parentId: 't',
        attrs: { turn_id: 'd', turn_run_id: 'resumed' },
      },
      false,
    ),
  ).rejects.toMatchObject({ code: 'STREAM_CANCELED' });
});

describe('answer timing persistence under the turn lock', () => {
  const timing = {
    version: 1 as const,
    answer_id: 'answer',
    run_id: 'run',
    status: 'complete' as const,
    started_at: new Date(1).toISOString(),
    completed_at: new Date(2001).toISOString(),
    duration_ms: 2000,
  };
  const rowsForTiming = () => [
    row('query', null, R.USER),
    row('answer', 'query', R.ASSISTANT, S.SUCCESS, {
      turn_id: 'query',
      turn_run_id: 'run',
      answer_timing: { ...timing, status: 'running', duration_ms: undefined },
      citations: [{ index: 1 }],
    }),
  ];

  it('merges timing without replacing other attrs and saves no duplicate completion', async () => {
    const { service, repo, rows } = fixture(rowsForTiming());
    await service.setAnswerTiming('answer', timing);
    expect(rows[1].attrs).toMatchObject({
      citations: [{ index: 1 }],
      answer_timing: timing,
    });
    await service.setAnswerTiming('answer', { ...timing, duration_ms: 9999 });
    expect(rows[1].attrs?.answer_timing?.duration_ms).toBe(2000);
    expect(repo.save).toHaveBeenCalledTimes(1);
  });
  it.each(['stopped', 'failed', 'canceled-run', 'wrong-run'])(
    'rejects completion for %s',
    async (state) => {
      const { service, rows, repo } = fixture(rowsForTiming());
      if (state === 'stopped') rows[1].status = S.STOPPED;
      if (state === 'failed') rows[1].status = S.FAILED;
      if (state === 'canceled-run') rows[0].attrs = { stopped_runs: ['run'] };
      if (state === 'wrong-run') rows[1].attrs!.turn_run_id = 'other';
      expect(await service.setAnswerTiming('answer', timing)).toBeNull();
      expect(repo.save).not.toHaveBeenCalled();
    },
  );

  it.each(['failed', 'stopped'] as const)(
    'persists %s timing on a steered row already closed as SUCCESS',
    async (status) => {
      const { service, repo, rows } = fixture(rowsForTiming());
      const terminal = {
        version: 1 as const,
        answer_id: 'answer',
        run_id: 'run',
        status,
        started_at: new Date(1).toISOString(),
        completed_at: new Date(2001).toISOString(),
      };
      const saved = await service.finalizeAnswerTiming('answer', terminal);
      expect(saved?.attrs?.answer_timing?.status).toBe(status);
      expect(rows[1].status).toBe(S.SUCCESS);
      expect(repo.save).toHaveBeenCalledTimes(1);
    },
  );

  it('does not finalize a closed row for another run, answer or after a terminal timing', async () => {
    const wrongRun = fixture(rowsForTiming());
    expect(
      await wrongRun.service.finalizeAnswerTiming('answer', {
        ...timing,
        status: 'failed',
        run_id: 'other',
      }),
    ).toBeNull();
    expect(wrongRun.repo.save).not.toHaveBeenCalled();

    const wrongAnswer = fixture(rowsForTiming());
    expect(
      await wrongAnswer.service.finalizeAnswerTiming('answer', {
        ...timing,
        status: 'failed',
        answer_id: 'other',
      }),
    ).toBeNull();
    expect(wrongAnswer.repo.save).not.toHaveBeenCalled();

    const finished = fixture(rowsForTiming());
    finished.rows[1].attrs!.answer_timing = { ...timing, status: 'complete' };
    expect(
      await finished.service.finalizeAnswerTiming('answer', {
        ...timing,
        status: 'failed',
      }),
    ).toMatchObject({ id: 'answer' });
    expect(finished.repo.save).not.toHaveBeenCalled();
  });
});

describe('unified cross-client timing outcomes', () => {
  const startedAt = new Date(1).toISOString();
  const attrs = {
    turn_id: 'q1',
    turn_run_id: 'run',
    answer_timing: {
      version: 1,
      answer_id: 'a',
      run_id: 'run',
      status: 'running',
      started_at: startedAt,
    },
  };
  it('persists stop without inventing a complete-answer duration, including after EOS', async () => {
    for (const state of [S.STREAMING, S.SUCCESS]) {
      const { service, rows } = fixture([
        row('q1', null, R.USER),
        row('a1', 'q1', R.ASSISTANT, state, attrs),
      ]);
      await service.stopRunning('n', 'c', undefined, 'a1', {
        id: 'run',
        queryId: 'q1',
      });
      expect(rows[1].attrs?.answer_timing).toMatchObject({
        status: 'stopped',
        answer_id: 'a',
      });
      expect(rows[1].attrs?.answer_timing?.duration_ms).toBeUndefined();
    }
  });
});

it('stops post-EOS timing when cancellation arrives on another instance without an active session', async () => {
  const { service, rows } = fixture([
    row('q1', null, R.USER),
    row('a1', 'q1', R.ASSISTANT, S.SUCCESS, {
      turn_id: 'q1',
      turn_run_id: 'run',
      answer_timing: {
        version: 1,
        answer_id: 'a',
        run_id: 'run',
        status: 'running',
        started_at: new Date(1).toISOString(),
      },
    }),
  ]);
  await service.stopRunning('n', 'c', undefined, 'a1');
  expect(rows[0].attrs?.stopped_runs).toContain('run');
  expect(rows[1].attrs?.answer_timing?.status).toBe('stopped');
});

it('stops the original run after an intervening steer message', async () => {
  const attrs = { turn_id: 'q', turn_run_id: 'run' };
  const { service, rows } = fixture([
    row('q', null, R.USER),
    row('a', 'q', R.ASSISTANT, S.SUCCESS, attrs),
    row('steer', 'a', R.USER, S.SUCCESS, attrs),
    row('reply', 'steer', R.ASSISTANT, S.STREAMING, attrs),
  ]);
  await service.stopRunning('n', 'c', undefined, 'reply');
  expect(rows[0].attrs?.stopped_runs).toContain('run');
  expect(rows[2].status).toBe(S.SUCCESS);
  expect(rows[3].status).toBe(S.STOPPED);
});
