import { posthogEventAttributes } from './posthog-event';
const id = '7cfa8e55-7a81-4125-9e1f-446b4b2d069f';
it('attaches a validated click ID without replacing trace context', () => {
  const headers = { 'x-posthog-event-id': id, traceparent: 'unchanged' };
  expect(posthogEventAttributes({ headers })).toEqual({
    'posthog.event_id': id,
  });
  expect(headers.traceparent).toBe('unchanged');
});
it('ignores absent, malformed or repeated values', () => {
  for (const value of [undefined, '', 'invalid', [id, id], id + ',' + id])
    expect(
      posthogEventAttributes({ headers: { 'x-posthog-event-id': value } }),
    ).toEqual({});
});
