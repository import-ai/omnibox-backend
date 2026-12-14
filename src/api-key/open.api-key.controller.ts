import { Controller, Delete, Get, Header } from '@nestjs/common';
import {
  ApiOperation,
  ApiResponse,
  ApiSecurity,
  ApiTags,
} from '@nestjs/swagger';
import { APIKeyInfoResponseDto } from 'omniboxd/api-key/api-key.dto';
import { APIKey as APIKeyEntity } from 'omniboxd/api-key/api-key.entity';
import { APIKeyService } from 'omniboxd/api-key/api-key.service';
import { APIKey, APIKeyAuth } from 'omniboxd/auth/decorators';
import { SkipOpenAPIQuota } from 'omniboxd/open-api/open-api-quota.decorator';

@ApiTags('API Keys')
@ApiSecurity('api-key')
@SkipOpenAPIQuota()
@Controller('open/api/v1/api-keys')
export class OpenAPIKeyController {
  constructor(private readonly apiKeyService: APIKeyService) {}

  @Get('info')
  @APIKeyAuth()
  @ApiOperation({
    summary: 'Get API key information',
    description:
      'Returns the current API key, user, namespace, namespace tier, usage, quota, root resource scope, and configured permissions.',
  })
  @ApiResponse({
    status: 200,
    description: 'API key information retrieved successfully',
    type: APIKeyInfoResponseDto,
  })
  @ApiResponse({ status: 401, description: 'Invalid or missing API key' })
  @ApiResponse({ status: 403, description: 'Insufficient permissions' })
  async info(@APIKey() apiKey: APIKeyEntity): Promise<APIKeyInfoResponseDto> {
    return await this.apiKeyService.info(apiKey);
  }

  @Get('info/summary')
  @APIKeyAuth()
  @Header('Cache-Control', 'no-store')
  async summary(@APIKey() apiKey: APIKeyEntity) {
    const { namespace, openApiRequestsQuota } =
      await this.apiKeyService.info(apiKey);
    const { resource_scope, root_resource_id, permissions } = apiKey.attrs;
    return {
      namespace: namespace.name,
      scope: resource_scope ?? 'resource',
      root: root_resource_id,
      permissions,
      remaining_24h: openApiRequestsQuota?.remaining ?? null,
    };
  }

  @Delete()
  @APIKeyAuth()
  @ApiOperation({
    summary: 'Delete the current API key',
    description:
      'Deletes the current API key and related application records. The key can no longer be used after this request succeeds.',
  })
  @ApiResponse({ status: 200, description: 'API key deleted successfully' })
  @ApiResponse({ status: 401, description: 'Invalid or missing API key' })
  async delete(@APIKey() apiKey: APIKeyEntity): Promise<void> {
    // The bot replies to the user itself; notifying it again would send a
    // second success message.
    return await this.apiKeyService.delete(apiKey.id, {
      notifyBoundApplications: false,
    });
  }
}
