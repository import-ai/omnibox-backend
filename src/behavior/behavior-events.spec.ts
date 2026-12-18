import { TraceMessageDto } from 'omniboxd/trace/dto/trace-message.dto';

import { clientBehaviorEvent } from './behavior-events';
const now = Date.parse('2026-11-11T00:00:00Z');
const id = 'c2b32a35-0b7d-43bb-b0fd-bd75aed99159';
const common = {
  schema_version: 1,
  event_id: id,
  occurred_at: new Date(now).toISOString(),
};
it('rejects client-forged persisted success, preserving only visible-reading success', () => {
  const props = {
    ...common,
    action_id: id,
    action_started_at: common.occurred_at,
    action_type: 'resource_add',
    status: 'success',
    result_source: 'server',
  };
  expect(
    clientBehaviorEvent({ name: 'core_action_result', props }, now),
  ).toBeUndefined();
  expect(
    clientBehaviorEvent(
      {
        name: 'core_action_result',
        props: {
          ...props,
          action_type: 'resource_read',
          result_source: 'visible_reading',
        },
      },
      now,
    ),
  ).toBeDefined();
});
it('accepts a midnight slice by its start day and drops accidental private dimensions', () => {
  const event = {
    name: 'active_duration',
    props: {
      ...common,
      started_at: '2026-11-10T15:59:59.000Z',
      ended_at: '2026-11-10T16:00:00.000Z',
      duration_ms: 1000,
      business_date: '2026-11-10',
      content: 'private',
      url: 'private',
    },
  };
  expect(clientBehaviorEvent(event, now)?.props.content).toBeUndefined();
  expect(clientBehaviorEvent(event, now)?.props.business_date).toBe(
    '2026-11-10',
  );
  expect(
    clientBehaviorEvent(
      { ...event, props: { ...event.props, duration_ms: 9000 } },
      now,
    ),
  ).toBeUndefined();
  expect(
    clientBehaviorEvent(
      { ...event, props: { ...event.props, business_date: '2026-11-11' } },
      now,
    ),
  ).toBeUndefined();
});
it('leaves pre-existing button/auth/chat telemetry unchanged', () => {
  const event = { name: 'button_click', props: { module: 'resources' } };
  expect(clientBehaviorEvent(event, now)).toBe(event);
});

it('retains bounded rollout fields only for migrated clients without weakening outcome ownership', () => {
  const props = {
    ...common,
    action_type: 'resource_add',
    action_id: id,
    action_started_at: common.occurred_at,
    contract_version: 1,
    client_version: '0.1.61',
    client_build: 'ab85f9a',
    migration_group: 'shadow',
    pairing_excluded: true,
    finger: 'private',
    failure_reason: 'private message',
    error: 'private',
  };
  const start = { name: 'core_action_start', props };
  const clean = clientBehaviorEvent(start, now)?.props;
  expect(clean).toMatchObject({
    contract_version: 1,
    migration_group: 'shadow',
    client_version: '0.1.61',
    client_build: 'ab85f9a',
    pairing_excluded: true,
  });
  expect(clean).not.toHaveProperty('finger');
  expect(clean).not.toHaveProperty('failure_reason');
  expect(clean).not.toHaveProperty('error');
  expect(
    clientBehaviorEvent({ name: 'core_action_result', props }, now),
  ).toBeUndefined();
  const malformed = clientBehaviorEvent(
    {
      ...start,
      props: {
        ...props,
        migration_group: 'unknown',
        client_build: 'private text',
        client_version: 'v'.repeat(65),
      },
    },
    now,
  )?.props;
  expect(malformed).not.toHaveProperty('migration_group');
  expect(malformed).not.toHaveProperty('client_version');
  expect(malformed).not.toHaveProperty('client_build');
  const old = clientBehaviorEvent(
    { ...start, props: { ...props, contract_version: undefined } },
    now,
  )?.props;
  expect(old).not.toHaveProperty('migration_group');
  expect(old?.finger).toBe(props.finger);
  expect(old).not.toHaveProperty('error');
});

it('keeps the build that produced a queued segment after an app upgrade', () => {
  const event = clientBehaviorEvent(
    {
      name: 'active_duration',
      props: {
        ...common,
        started_at: common.occurred_at,
        ended_at: new Date(now + 1000).toISOString(),
        duration_ms: 1000,
        business_date: '2026-11-11',
        contract_version: 1,
        migration_group: 'control',
        client_build: '123',
        client_version: '1.2.3',
        pairing_excluded: true,
      },
    },
    now,
  )!;
  const delivery = { clientVersion: '1.2.4', clientBuild: '124' };
  const message = TraceMessageDto.fromEvent(event, delivery);
  expect(message.clientBuild).toBe('124');
  expect(JSON.parse(message.eventProps!)).toMatchObject({
    migration_group: 'control',
    client_version: '1.2.3',
    client_build: '123',
  });
  expect(event.props).not.toHaveProperty('pairing_excluded');
  const other = TraceMessageDto.fromEvent(
    { ...event, name: 'button_click' },
    delivery,
  );
  expect(JSON.parse(other.eventProps!).client_build).toBe('124');
});
