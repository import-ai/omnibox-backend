import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { trace } from '@opentelemetry/api';
import { getActiveTraceHeaders } from 'omniboxd/tracing/trace-headers';

export interface CoreOpReportEvent {
  userId: string;
  traceId: string;
  occurredAt: Date;
}

export type CoreOpHandler = (
  event: CoreOpReportEvent,
) => void | Promise<unknown>;

const MAX_SKIPPED_CORE_OP_USERS = 50_000;

@Injectable()
export class AttributionReporter {
  private readonly proUrl: string | undefined;
  private readonly seenActivity = new Set<string>();
  private readonly skippedCoreOpUsers = new Set<string>();
  private coreOpHandler?: CoreOpHandler;
  private seenDay = '';

  constructor(private readonly configService: ConfigService) {
    this.proUrl = this.configService.get<string>('OBB_PRO_URL');
  }

  registerCoreOpHandler(handler: CoreOpHandler): void {
    this.coreOpHandler = handler;
  }

  reportActivity(userId: string): void {
    const day = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());
    if (this.seenDay !== day) {
      this.seenDay = day;
      this.seenActivity.clear();
    }
    if (this.seenActivity.has(userId)) return;
    void this.postEvent(userId);
  }

  reportCoreOp(userId: string, traceId: string, occurredAt: Date): void {
    if (!userId || !traceId) return;
    if (this.coreOpHandler) {
      void Promise.resolve(
        this.coreOpHandler({ userId, traceId, occurredAt }),
      ).catch((error) => this.recordCoreOpError(userId, error));
      return;
    }
    if (!this.proUrl || this.skippedCoreOpUsers.has(userId)) return;
    void this.postCoreOp(userId, traceId, occurredAt);
  }

  private async postEvent(userId: string): Promise<void> {
    if (!this.proUrl || !userId) return;
    try {
      const response = await fetch(
        `${this.proUrl}/internal/api/v1/attribution/user-events`,
        {
          method: 'POST',
          headers: {
            ...getActiveTraceHeaders(),
            'content-type': 'application/json',
          },
          body: JSON.stringify({ user_id: userId }),
          signal: AbortSignal.timeout(2_000),
        },
      );
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      this.seenActivity.add(userId);
    } catch (error) {
      const span = trace.getActiveSpan();
      if (error instanceof Error) {
        span?.recordException(error);
      }
      span?.addEvent('attribution.activity.failed', {
        'user.id': userId,
        'error.message': error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async postCoreOp(
    userId: string,
    traceId: string,
    occurredAt: Date,
  ): Promise<void> {
    if (!this.proUrl) return;
    try {
      const response = await fetch(
        `${this.proUrl}/internal/api/v1/attribution/core-ops`,
        {
          method: 'POST',
          headers: {
            ...getActiveTraceHeaders(),
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            user_id: userId,
            trace_id: traceId,
            occurred_at: occurredAt.toISOString(),
          }),
          signal: AbortSignal.timeout(2_000),
        },
      );
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      const body = (await response.json().catch(() => null)) as {
        eligible?: boolean;
      } | null;
      if (body?.eligible === false) {
        this.markCoreOpUserSkipped(userId);
      }
    } catch (error) {
      this.recordCoreOpError(userId, error);
    }
  }

  private markCoreOpUserSkipped(userId: string): void {
    if (this.skippedCoreOpUsers.size >= MAX_SKIPPED_CORE_OP_USERS) {
      const oldest = this.skippedCoreOpUsers.values().next().value;
      if (oldest !== undefined) {
        this.skippedCoreOpUsers.delete(oldest);
      }
    }
    this.skippedCoreOpUsers.add(userId);
  }

  private recordCoreOpError(userId: string, error: unknown): void {
    const span = trace.getActiveSpan();
    if (error instanceof Error) {
      span?.recordException(error);
    }
    span?.addEvent('attribution.core_op.failed', {
      'user.id': userId,
      'error.message': error instanceof Error ? error.message : String(error),
    });
  }
}
