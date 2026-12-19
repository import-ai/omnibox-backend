import type { IncomingMessage } from 'node:http';

export function posthogEventAttributes(
  request: Pick<IncomingMessage, 'headers'>,
): Record<string, string | string[]> {
  const id = request.headers['x-posthog-event-id'];
  return id === undefined ? {} : { 'posthog.event_id': id };
}
