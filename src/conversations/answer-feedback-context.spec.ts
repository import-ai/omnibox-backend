import { answerFeedbackContext } from './answer-feedback-context';

const eventId = '64245ad0-9fd2-40f5-ae9a-85d0f652bddf';
const exposureId = '64f546c3-714a-4533-a402-2fe647c5ca99';
const headers = {
  'x-posthog-event-id': eventId,
  'x-client-platform': 'ios',
  'x-client-version': '0.1.66',
};

it('only accepts the click attribution fields, without requiring exposure', () => {
  expect(
    answerFeedbackContext({
      ...headers,
      'x-client-model': 'private',
      'x-posthog-user-id': 'forged',
      'x-posthog-properties': '{"state":"dislike"}',
    }),
  ).toStrictEqual({ eventId, platform: 'ios', appVersion: '0.1.66' });
  expect(
    answerFeedbackContext({
      ...headers,
      'x-client-platform': 'android',
      'x-posthog-exposure-id': exposureId,
    }),
  ).toStrictEqual({
    eventId,
    platform: 'android',
    appVersion: '0.1.66',
    exposureId,
  });
});

it('ignores missing attribution instead of rejecting the request', () => {
  expect(answerFeedbackContext()).toBeUndefined();
  expect(
    answerFeedbackContext({ ...headers, 'x-posthog-event-id': undefined }),
  ).toBeUndefined();
});

it.each([
  { 'x-client-platform': 'web' },
  { 'x-client-platform': 'ios, android' },
  { 'x-client-version': '1.2.3-private' },
  { 'x-client-version': '1234567.2.3' },
  { 'x-client-version': ['1.2.3'] },
  { 'x-posthog-event-id': 'private' },
  { 'x-posthog-event-id': [eventId] },
  { 'x-posthog-event-id': `${eventId}, ${eventId}` },
  { 'x-posthog-exposure-id': 'private' },
  { 'x-posthog-exposure-id': [exposureId] },
])('ignores invalid attribution %j', (invalid) => {
  expect(answerFeedbackContext({ ...headers, ...invalid })).toBeUndefined();
});

const webClick = '01941f66-f431-7362-a36e-72a2241ea6df';

it.each([webClick, eventId])(
  'accepts a web click %s with a build hash',
  (id) => {
    expect(
      answerFeedbackContext({
        'x-client-platform': 'web',
        'x-client-version': '41f6ac210',
        'x-posthog-event-id': id,
        'x-posthog-exposure-id': exposureId,
      }),
    ).toStrictEqual({
      eventId: id,
      exposureId,
      platform: 'web',
      appVersion: '41f6ac210',
    });
  },
);

it('keeps web click and version formats scoped to web', () => {
  expect(
    answerFeedbackContext({ ...headers, 'x-posthog-event-id': webClick }),
  ).toBeUndefined();
  expect(
    answerFeedbackContext({ ...headers, 'x-client-version': '41f6ac210' }),
  ).toBeUndefined();
  expect(
    answerFeedbackContext({
      ...headers,
      'x-client-platform': 'web',
      'x-client-version': 'unknown',
    }),
  ).toBeUndefined();
});
