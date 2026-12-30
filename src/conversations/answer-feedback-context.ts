import type { IncomingHttpHeaders } from 'node:http';

import { isUUID } from 'class-validator';

export interface AnswerFeedbackContext {
  eventId: string;
  platform: 'ios' | 'android';
  appVersion: string;
  exposureId?: string;
}

// The app only attaches a click ID after consent. These fields are optional
// attribution, never a source of user identity or feedback state.
export function answerFeedbackContext(
  headers?: IncomingHttpHeaders,
): AnswerFeedbackContext | undefined {
  const eventId = headers?.['x-posthog-event-id'];
  const exposureId = headers?.['x-posthog-exposure-id'];
  const platform = headers?.['x-client-platform'];
  const appVersion = headers?.['x-client-version'];
  if (
    typeof eventId !== 'string' ||
    !isUUID(eventId, '4') ||
    (platform !== 'ios' && platform !== 'android') ||
    typeof appVersion !== 'string' ||
    !/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(appVersion) ||
    (exposureId !== undefined &&
      (typeof exposureId !== 'string' || !isUUID(exposureId, '4')))
  ) {
    return undefined;
  }
  return {
    eventId,
    platform,
    appVersion,
    ...(exposureId && { exposureId }),
  };
}
