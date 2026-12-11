import { ConfigService } from '@nestjs/config';

import { ApplicationsService } from './applications.service';
import { WechatBot } from './apps/wechat-bot';

describe('ApplicationsService chatbot API key classification', () => {
  it('recognizes a bound chatbot even when its channel is disabled', async () => {
    const repository = {
      find: jest.fn().mockResolvedValue([{ appId: WechatBot.appId }]),
    };
    const service = new ApplicationsService(
      repository as never,
      new WechatBot({} as never, {} as never, {} as never, {} as never),
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { t: (key: string) => key } as never,
      new ConfigService({ OBB_ENABLED_APPLICATIONS: '' }),
    );

    const apiKey = { id: 'key', userId: 'user', namespaceId: 'namespace' };
    await expect(
      service.create(WechatBot.appId, apiKey.namespaceId, apiKey.userId),
    ).rejects.toHaveProperty('code', 'APP_NOT_FOUND');
    await expect(service.isBotApiKey(apiKey)).resolves.toBe(true);
    expect(repository.find).toHaveBeenCalledWith({
      select: { appId: true },
      where: {
        apiKeyId: apiKey.id,
        userId: apiKey.userId,
        namespaceId: apiKey.namespaceId,
      },
    });
  });
});
