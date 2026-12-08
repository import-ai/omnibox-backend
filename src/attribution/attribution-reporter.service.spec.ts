import { ConfigService } from '@nestjs/config';
import { trace } from '@opentelemetry/api';

import { AttributionReporter } from './attribution-reporter.service';

describe('AttributionReporter', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('posts activity once per user per day after a successful response', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
    } as Response);
    const reporter = new AttributionReporter({
      get: () => 'http://pro',
    } as unknown as ConfigService);

    reporter.reportActivity('user-1');
    await new Promise((resolve) => setTimeout(resolve, 0));
    reporter.reportActivity('user-1');
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledWith(
      'http://pro/internal/api/v1/attribution/user-events',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ user_id: 'user-1' }),
      }),
    );
  });

  it('retries after a failed post', async () => {
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce({ ok: false, status: 500 } as Response)
      .mockResolvedValueOnce({ ok: true } as Response);
    const reporter = new AttributionReporter({
      get: () => 'http://pro',
    } as unknown as ConfigService);

    reporter.reportActivity('user-1');
    await new Promise((resolve) => setTimeout(resolve, 0));
    reporter.reportActivity('user-1');
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('records a span event when the activity post fails', async () => {
    const addEvent = jest.fn();
    const recordException = jest.fn();
    jest.spyOn(trace, 'getActiveSpan').mockReturnValue({
      addEvent,
      recordException,
    } as never);
    jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: false,
      status: 500,
    } as Response);
    const reporter = new AttributionReporter({
      get: () => 'http://pro',
    } as unknown as ConfigService);

    reporter.reportActivity('user-1');
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(recordException).toHaveBeenCalled();
    expect(addEvent).toHaveBeenCalledWith(
      'attribution.activity.failed',
      expect.objectContaining({ 'user.id': 'user-1' }),
    );
  });

  it('does nothing when OBB_PRO_URL is empty', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch');
    const reporter = new AttributionReporter({
      get: () => '',
    } as unknown as ConfigService);

    reporter.reportActivity('user-1');
    reporter.reportCoreOp(
      'user-1',
      'trace-1',
      new Date('2026-12-09T00:00:00Z'),
    );
    await Promise.resolve();

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('invokes registered in-process core op handler without HTTP fetch', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch');
    const handler = jest.fn().mockResolvedValue(undefined);
    const reporter = new AttributionReporter({
      get: () => 'http://pro',
    } as unknown as ConfigService);
    reporter.registerCoreOpHandler(handler);

    const occurredAt = new Date('2026-12-09T01:00:00.000Z');
    reporter.reportCoreOp('user-1', 'trace-1', occurredAt);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(handler).toHaveBeenCalledWith({
      userId: 'user-1',
      traceId: 'trace-1',
      occurredAt,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('posts core ops to pro and caches users marked ineligible', async () => {
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ eligible: true }),
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ eligible: false }),
      } as Response);
    const reporter = new AttributionReporter({
      get: () => 'http://pro',
    } as unknown as ConfigService);

    const t1 = new Date('2026-12-09T01:00:00.000Z');
    const t2 = new Date('2026-12-09T01:01:00.000Z');
    const t3 = new Date('2026-12-09T01:02:00.000Z');
    reporter.reportCoreOp('user-1', 'trace-1', t1);
    await new Promise((resolve) => setTimeout(resolve, 0));
    reporter.reportCoreOp('user-1', 'trace-2', t2);
    await new Promise((resolve) => setTimeout(resolve, 0));
    reporter.reportCoreOp('user-1', 'trace-3', t3);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(fetchSpy).toHaveBeenNthCalledWith(
      1,
      'http://pro/internal/api/v1/attribution/core-ops',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          user_id: 'user-1',
          trace_id: 'trace-1',
          occurred_at: t1.toISOString(),
        }),
      }),
    );
  });

  it('does not cache user as skipped when core op post fails', async () => {
    const addEvent = jest.fn();
    const recordException = jest.fn();
    jest.spyOn(trace, 'getActiveSpan').mockReturnValue({
      addEvent,
      recordException,
    } as never);
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce({ ok: false, status: 503 } as Response)
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ eligible: true }),
      } as Response);
    const reporter = new AttributionReporter({
      get: () => 'http://pro',
    } as unknown as ConfigService);

    reporter.reportCoreOp(
      'user-1',
      'trace-1',
      new Date('2026-12-09T01:00:00Z'),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    reporter.reportCoreOp(
      'user-1',
      'trace-2',
      new Date('2026-12-09T01:01:00Z'),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(recordException).toHaveBeenCalled();
    expect(addEvent).toHaveBeenCalledWith(
      'attribution.core_op.failed',
      expect.objectContaining({ 'user.id': 'user-1' }),
    );
  });
});
