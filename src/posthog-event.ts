import type { IncomingMessage } from 'node:http';

export function posthogEventAttributes(
  request: Pick<IncomingMessage, 'headers'>,
): Record<string, string> {
  const id = request.headers['x-posthog-event-id'];
  return typeof id === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      id,
    )
    ? { 'posthog.event_id': id.toLowerCase() }
    : {};
}
