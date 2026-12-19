import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { ExpressInstrumentation } from '@opentelemetry/instrumentation-express';
import { ExpressLayerType } from '@opentelemetry/instrumentation-express/build/src/enums/ExpressLayerType';
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import { NestInstrumentation } from '@opentelemetry/instrumentation-nestjs-core';
import { TypeormInstrumentation } from '@opentelemetry/instrumentation-typeorm';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { NodeSDK } from '@opentelemetry/sdk-node';
import { BatchSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { ATTR_SERVICE_NAME } from '@opentelemetry/semantic-conventions';
import { ServerResponse } from 'http';
import {
  DropEmptyPollSpanProcessor,
  EMPTY_POLL_TRACE_ATTR,
} from 'omniboxd/tracing/drop-empty-poll-span-processor';
import { isEmpty } from 'omniboxd/utils/is-empty';

import { posthogEventAttributes } from './posthog-event';

const env = process.env.ENV || 'unknown';
const enableTypeormInstrumentation =
  process.env.ENABLE_TYPEORM_INSTRUMENTATION === 'true';
const serviceName = `omnibox-backend`;

function isTracingEnabled(): boolean {
  if (process.env.JEST_WORKER_ID !== undefined) {
    return false;
  }

  return !isEmpty(process.env.OTEL_EXPORTER_OTLP_ENDPOINT);
}

// Initialize OpenTelemetry SDK
let sdk: NodeSDK | null = null;

if (isTracingEnabled()) {
  const otlpEndpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT!;
  const url = `${otlpEndpoint}/v1/traces`;

  const otlpTraceExporter = new OTLPTraceExporter({ url });
  const spanProcessor = new DropEmptyPollSpanProcessor(
    new BatchSpanProcessor(otlpTraceExporter),
  );

  const excludedUrls = ['/api/v1/health'];

  sdk = new NodeSDK({
    resource: resourceFromAttributes({
      [ATTR_SERVICE_NAME]: serviceName,
      ['deployment.environment']: env,
    }),
    spanProcessors: [spanProcessor],
    instrumentations: [
      new HttpInstrumentation({
        startIncomingSpanHook: posthogEventAttributes,
        ignoreIncomingRequestHook: (req) => {
          const pathname = new URL(req.url!, 'http://localhost').pathname;
          return excludedUrls.some((url) => pathname === url) || false;
        },
        applyCustomAttributesOnSpan: (span, _request, response) => {
          const locals = (
            response as ServerResponse & {
              locals?: { dropEmptyPollTrace?: boolean };
            }
          ).locals;
          if (
            response instanceof ServerResponse &&
            locals?.dropEmptyPollTrace === true
          ) {
            span.setAttribute(EMPTY_POLL_TRACE_ATTR, true);
          }
        },
      }),
      new ExpressInstrumentation({
        ignoreLayersType: [ExpressLayerType.MIDDLEWARE],
      }),
      new NestInstrumentation(),
      ...(enableTypeormInstrumentation ? [new TypeormInstrumentation()] : []),
    ],
  });
}

export default sdk;

process.on('SIGTERM', () => {
  if (!sdk) {
    return;
  }
  sdk
    .shutdown()
    .then(
      () => console.log('SDK shut down successfully'),
      (err) => console.log('Error shutting down SDK', err),
    )
    .finally(() => process.exit(0));
});
