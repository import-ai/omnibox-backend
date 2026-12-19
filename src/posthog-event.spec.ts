import { posthogEventAttributes } from './posthog-event';

it.each(['7CFA8E55-7A81-4125-9E1F-446B4B2D069F', 'Click-AbC', 'a, b', ''])(
  'records the event header %j as received without changing trace context',
  (id) => {
    const headers = { 'x-posthog-event-id': id, traceparent: 'unchanged' };
    expect(posthogEventAttributes({ headers })).toEqual({
      'posthog.event_id': id,
    });
    expect(headers.traceparent).toBe('unchanged');
  },
);

it('omits the attribute when the header is missing', () => {
  expect(posthogEventAttributes({ headers: {} })).toEqual({});
});
