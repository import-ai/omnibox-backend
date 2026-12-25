import { parseStatus } from './parse-status';
import { Task } from './tasks.entity';
const row = (id: string, status: string, extra = {}) =>
  ({ id, status, ...extra }) as Task;
it('ignores replaced attempts and prioritizes active deliveries', () => {
  expect(
    parseStatus([
      row('3', 'finished', { retriedFromTaskId: '2' }),
      row('2', 'error'),
    ]).parse_status,
  ).toBeNull();
  expect(
    parseStatus([
      row('1', 'finished', { payload: { delivery_pending: true } }),
      row('2', 'error'),
    ]).parse_status,
  ).toBe('parsing');
  expect(parseStatus([row('1', 'canceled')]).parse_status).toBe('failed');
  expect(parseStatus([row('1', 'insufficient_quota')])).toEqual({
    parse_status: 'limited',
    parse_failure_code: 'INSUFFICIENT_CREDITS',
  });
});
