import { MessageStatus } from 'omniboxd/messages/entities/message.entity';

import {
  BranchNode,
  branchRelations,
  branchTurns,
  conversationBranch,
  shareableAnswerIds,
} from './conversation-branch';

const node = (
  id: string,
  parent_id: string | null,
  role: string,
  extra: Partial<BranchNode> = {},
): BranchNode => ({
  id,
  parent_id,
  role,
  status: MessageStatus.SUCCESS,
  has_content: true,
  has_tool_calls: false,
  is_decision: false,
  ...extra,
});

describe('conversation history branches', () => {
  const nodes = [
    node('q1', null, 'user'),
    node('tool-call', 'q1', 'assistant', { has_tool_calls: true }),
    node('approval', 'tool-call', 'user', { is_decision: true }),
    node('a1', 'approval', 'assistant'),
    node('q2', 'a1', 'user'),
    node('a2', 'q2', 'assistant'),
    node('retry', 'q2', 'assistant'),
  ];
  it('keeps approvals in the same turn and pins older branches', () => {
    expect(
      branchTurns(conversationBranch(nodes, 'a2')).map((turn) =>
        turn.map((item) => item.id),
      ),
    ).toEqual([
      ['q1', 'tool-call', 'approval', 'a1'],
      ['q2', 'a2'],
    ]);
    expect(shareableAnswerIds(conversationBranch(nodes, 'retry'))).toEqual([
      'a1',
      'retry',
    ]);
    expect(branchRelations(nodes).siblings(nodes[5])).toEqual(['a2', 'retry']);
  });
  it('rejects missing and cyclic ancestry', () => {
    expect(() => conversationBranch(nodes, 'missing')).toThrow();
    expect(() =>
      conversationBranch([node('a', 'b', 'user'), node('b', 'a', 'assistant')]),
    ).toThrow();
    expect(branchTurns(conversationBranch([]))).toEqual([]);
  });
});

it('omits empty cancelled alternatives but retains their navigable descendants', () => {
  const q = node('q', null, 'user');
  const stop = node('stop', 'q', 'assistant', {
    has_content: false,
    status: MessageStatus.STOPPED,
    stopped_before_output: true,
  });
  const answer = node('answer', 'q', 'assistant');
  expect(branchRelations([q, stop, answer]).siblings(answer)).toEqual([
    'answer',
  ]);
  const next = node('next', 'stop', 'user');
  const branches = branchRelations([q, stop, answer, next]);
  expect(branches.siblings(answer)).toEqual(['stop', 'answer']);
  expect(branches.leaf('stop')).toBe('next');
});

it('pages by final answers, not process frames, without crossing into the next question', () => {
  const q = node('q', null, 'user');
  const process = { answer_phase: 'process' as const };
  const answer = { answer_phase: 'answer' as const };
  const a = node('a', 'p', 'assistant', answer);
  const b = node('b', 'p2', 'assistant', answer);
  const graph = branchRelations([
    q,
    node('p', 'q', 'assistant', process),
    a,
    node('next', 'a', 'user'),
    node('later', 'next', 'assistant'),
    node('p1', 'q', 'assistant', process),
    node('p2', 'p1', 'assistant', process),
    b,
    node('legacy', 'q', 'assistant'),
  ]);
  for (const result of [a, b]) {
    expect(graph.siblings(result)).toEqual(['a', 'b', 'legacy']);
  }
  expect(graph.leaf('a')).toBe('later');
});

it('keeps a stopped process reachable without paging into a later turn', () => {
  const q = node('q', null, 'user');
  const stop = node('s', 'q', 'assistant', {
    answer_phase: 'process',
    status: MessageStatus.STOPPED,
  });
  const b = node('b', 'p', 'assistant', { answer_phase: 'answer' });
  const branches = branchRelations([
    q,
    stop,
    node('next', 's', 'user'),
    node('other', 'next', 'assistant'),
    node('p', 'q', 'assistant', { answer_phase: 'process' }),
    b,
  ]);
  expect(branches.siblings(b)).toEqual(['s', 'b']);
  expect(branches.leaf('s')).toBe('other');
});
