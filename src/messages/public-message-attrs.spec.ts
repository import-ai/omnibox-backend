import type { MessageAttrs } from 'omniboxd/messages/entities/message.entity';

import { publicMessageAttrs } from './public-message-attrs';

describe('publicMessageAttrs', () => {
  it('promotes the process and answer phases to the top level', () => {
    expect(
      publicMessageAttrs({ context: { answer_phase: 'process' } }),
    ).toEqual({ answer_phase: 'process' });
    expect(publicMessageAttrs({ context: { answer_phase: 'answer' } })).toEqual(
      { answer_phase: 'answer' },
    );
  });

  it('ignores other phase values', () => {
    expect(publicMessageAttrs({ context: { answer_phase: 'other' } })).toEqual(
      {},
    );
    expect(
      publicMessageAttrs({ context: { secret: 'never returned' } }),
    ).toEqual({});
    expect(publicMessageAttrs({} as MessageAttrs)).toEqual({});
  });

  it('never leaks the private context', () => {
    const result = publicMessageAttrs({
      context: { secret: 'never returned', answer_phase: 'answer' },
    });
    expect(result).toEqual({ answer_phase: 'answer' });
    expect(result.context).toBeUndefined();
  });
});
