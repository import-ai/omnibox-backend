import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { I18nService } from 'nestjs-i18n';
import { supportsClientFeature } from 'omniboxd/utils/client-features';
import { map } from 'rxjs/operators';

function legacyFilterCode(code: unknown) {
  switch (code) {
    case 'content_filter_input':
    case 'content_filter_unknown':
      return 'content_review_rejected';
    case 'content_filter_output':
      return 'output_content_review_rejected';
    default:
      return undefined;
  }
}

/** Adapt only the outgoing copy, never shared replay buffers or stored messages. */
export function adaptChatResponse(
  payload: any,
  placeholder: string | undefined,
  legacyFilters = false,
): any {
  if (!payload || typeof payload !== 'object') return payload;

  // Nest SSE messages carry serialized chat events, including resumed events.
  if (typeof payload.data === 'string') {
    let event: any;
    try {
      event = JSON.parse(payload.data);
    } catch {
      return payload;
    }
    const compatible = adaptChatResponse(event, placeholder, legacyFilters);
    return compatible === event
      ? payload
      : { ...payload, data: JSON.stringify(compatible) };
  }
  if (payload.mapping && typeof payload.mapping === 'object') {
    return {
      ...payload,
      mapping: Object.fromEntries(
        Object.entries(payload.mapping).map(([id, message]) => [
          id,
          adaptChatResponse(message, placeholder, legacyFilters),
        ]),
      ),
    };
  }
  if (legacyFilters) {
    const code =
      payload.response_type === 'error' && legacyFilterCode(payload.code);
    if (code) return { ...payload, code };
    const errorCode = legacyFilterCode(payload.attrs?.error_code);
    if (errorCode) {
      payload = {
        ...payload,
        attrs: { ...payload.attrs, error_code: errorCode },
      };
    }
  }
  if (placeholder === undefined) return payload;
  const parts = payload.attrs?.composer?.display_parts;
  if (!Array.isArray(parts) || !parts.some((part) => part?.type === 'image'))
    return payload;
  return {
    ...payload,
    attrs: {
      ...payload.attrs,
      composer: {
        ...payload.attrs.composer,
        display_parts: parts.filter((part) => part?.type !== 'image'),
      },
    },
    ...(payload.message && !payload.message.content?.trim()
      ? {
          message: { ...payload.message, content: placeholder },
        }
      : {}),
  };
}

@Injectable()
export class ChatClientCompatibilityInterceptor implements NestInterceptor {
  constructor(private readonly i18n: I18nService) {}

  intercept(context: ExecutionContext, next: CallHandler) {
    const http = context.switchToHttp();
    const request = http.getRequest<Request>();
    const response = http.getResponse<Response>();
    // Nest commits SSE headers before subscribing; those streams are already no-cache.
    if (!response.headersSent) {
      response.vary('X-Client-Platform, X-Client-Version, X-Chat-Filter-Codes');
    }
    const legacyFilters = request.headers['x-chat-filter-codes'] !== '1';
    const images = supportsClientFeature(request.headers, 'conversationImages');
    if (images && !legacyFilters) return next.handle();
    const placeholder = images
      ? undefined
      : this.i18n.t('conversation.imageUpgradeRequired');
    return next
      .handle()
      .pipe(
        map((payload) =>
          adaptChatResponse(payload, placeholder, legacyFilters),
        ),
      );
  }
}
