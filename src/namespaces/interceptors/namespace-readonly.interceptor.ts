import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { Observable } from 'rxjs';

import { NamespacesQuotaService } from '../namespaces-quota.service';

@Injectable()
export class NamespaceReadonlyInterceptor implements NestInterceptor {
  constructor(
    private readonly namespacesQuotaService: NamespacesQuotaService,
  ) {}

  async intercept(
    context: ExecutionContext,
    next: CallHandler,
  ): Promise<Observable<any>> {
    const request = context.switchToHttp().getRequest();
    // Resolve namespace: from URL params (e.g. /namespaces/:namespaceId/...), body (e.g. collect/gzip), or API key (open API)
    const namespaceId =
      request.params?.namespaceId ??
      request.body?.namespace_id ??
      request.body?.namespaceId ??
      request.query?.namespace_id ??
      request.query?.namespaceId ??
      request.apiKey?.namespaceId;

    if (namespaceId) {
      await this.namespacesQuotaService.assertWritable(namespaceId);
    }

    return next.handle();
  }
}
