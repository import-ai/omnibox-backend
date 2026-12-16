import { Test, TestingModule } from '@nestjs/testing';
import { APIKey as APIKeyEntity } from 'omniboxd/api-key/api-key.entity';
import { APIKeyService } from 'omniboxd/api-key/api-key.service';

import { OpenAPIKeyController } from './open.api-key.controller';

describe('OpenAPIKeyController', () => {
  let controller: OpenAPIKeyController;
  let apiKeyService: { delete: jest.Mock };

  beforeEach(async () => {
    apiKeyService = { delete: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [OpenAPIKeyController],
      providers: [{ provide: APIKeyService, useValue: apiKeyService }],
    }).compile();

    controller = module.get<OpenAPIKeyController>(OpenAPIKeyController);
  });

  it('returns no key or user data in the installer summary', async () => {
    Object.assign(apiKeyService, {
      info: jest.fn().mockResolvedValue({
        namespace: { name: 'Notes' },
        apiKey: { value: 'hidden' },
        openApiRequestsQuota: { remaining: 0 },
      }),
    });
    const key = {
      value: 'hidden',
      attrs: { permissions: [], root_resource_id: 'root' },
    } as unknown as APIKeyEntity;
    expect(await controller.summary(key)).toEqual({
      namespace: 'Notes',
      scope: 'resource',
      root: 'root',
      permissions: [],
      remaining_24h: 0,
    });
  });

  // The bot itself replies to the user's unbind command, so the key deletion
  // it triggers must not send a second success message through the bot.
  it('deletes the key without notifying bound applications', async () => {
    const apiKey = { id: 'test-api-key-id' } as APIKeyEntity;

    await controller.delete(apiKey);

    expect(apiKeyService.delete).toHaveBeenCalledWith('test-api-key-id', {
      notifyBoundApplications: false,
    });
  });
});
